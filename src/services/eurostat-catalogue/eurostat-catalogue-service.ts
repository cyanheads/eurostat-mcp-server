/**
 * @fileoverview Eurostat Catalogue Service — fetches and caches the TOC TXT file,
 * provides dataset search and theme tree navigation.
 * @module services/eurostat-catalogue/eurostat-catalogue-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  invalidParams,
  McpError,
  notFound,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  decodeCursor,
  encodeCursor,
  fetchWithTimeout,
  logger,
  type PaginationState,
  requestContextService,
  runDetached,
  withExtra,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import {
  parseSdmxDataflowList,
  type SdmxDataflowSummary,
} from '@/services/eurostat-data/sdmx-metadata.js';
import { upstreamOutage } from '@/services/eurostat-outage.js';
import { cleanToken, foldForMatch, searchWords } from '@/services/fold-for-match.js';
import { awaitShared } from '@/services/shared-load.js';
import { type DimensionValueIndex, fetchDimensionValueIndex } from './dimension-value-index.js';
import {
  advancePastWordRun,
  catalogueSingulars,
  continuesWord,
  foldSearchText,
  isWordCharAt,
  occursAsWholeWord,
  occursAtWordStart,
  singularsOf,
} from './search-text.js';
import type { BrowseItem, DatasetResult, TocEntry } from './types.js';

/** Upper bound on datasets returned per search page, mirroring the tool's `limit` cap. */
const MAX_PAGE_SIZE = 100;

/** Most distinct words a search that matches no catalogue text looks for in dimension values. */
export const MAX_VALUE_SEARCH_WORDS = 10;

/** Most distinct words, in query order, a search that matches nothing names as held by no dataset. */
export const MAX_UNMATCHED_WORD_CHECKS = 32;

/**
 * How long a failed refresh keeps the stale cache in service before upstream is
 * tried again. `withRetry` bounds one load; this bounds the attempt rate, so
 * an upstream outage costs one fetch per minute rather than one per call. A failed
 * Comext merge is retried on the same schedule.
 */
const REFRESH_RETRY_COOLDOWN_MS = 60_000;

/**
 * Where each Comext collection is filed in the TOC tree, keyed by the stem of its
 * dataflows' `ESMS_HTML` metadata page (`ext_go_detail_sims.htm`, `prom_esms.htm`) —
 * the collection's own code, absent from the TOC. The labels carry "Comext" and
 * "PRODCOM" because two PRODCOM titles contain neither word, and search reads the
 * breadcrumb.
 */
const COMEXT_FOLDERS: Readonly<Record<string, { label: string; parent: string }>> = {
  ext_go_detail: {
    label: 'International trade in goods - detailed data (Comext)',
    parent: 'ext_go',
  },
  prom: {
    label: 'Statistics on the production of manufactured goods (PRODCOM)',
    parent: 'icts',
  },
};

/** Folder for a Comext dataflow whose metadata page names no collection in {@link COMEXT_FOLDERS}. */
const COMEXT_OTHER_FOLDER = {
  code: 'comext',
  label: 'Comext dissemination database - other collections',
};

/** The TOC folders the Comext collection folders are filed under. */
const COMEXT_PARENT_FOLDERS = new Set(Object.values(COMEXT_FOLDERS).map((f) => f.parent));

/** A dataset code on the Comext host's scheme, as a lowercased search token. */
const DS_CODE_TOKEN = /^ds-\d+$/;

/**
 * How a dataset matched a search, best first: 0, its label holds the words as a phrase
 * starting at a word start; 1, its label or code holds every word; 2, some word matched
 * only in its theme breadcrumb.
 */
export type SearchTier = 0 | 1 | 2;

/** One token slot in a singular-aware phrase matcher. */
interface PhraseSlot {
  sepBefore: string;
  singulars: readonly string[];
  typed: string;
}

/** Longest prefix shared by every non-empty string in `values`. */
function commonPrefix(values: readonly string[]): string {
  const [first = '', ...rest] = values;
  let end = first.length;
  for (const other of rest) {
    let k = 0;
    const limit = Math.min(end, other.length);
    while (k < limit && first.charCodeAt(k) === other.charCodeAt(k)) k += 1;
    end = k;
    if (end === 0) break;
  }
  return first.slice(0, end);
}

/** Whether `text` holds `word` as a substring or any allowed singular as a whole word. */
function matchesTokenText(
  text: string,
  word: string,
  singulars: readonly string[] | undefined,
): boolean {
  return (
    text.includes(word) ||
    (singulars?.some((singular) => occursAsWholeWord(text, singular)) ?? false)
  );
}

/**
 * Deterministic token-sequence match for a singular-aware phrase at `start` in `label`.
 * At most one candidate in `[typed, ...singulars]` can match at a position because every
 * singular requires a non-word boundary immediately after it while longer forms continue
 * with a word letter (and `-ies` vs `-y` diverge at `i` vs `y`), so matching never backtracks.
 */
function matchPhraseSlotsAt(label: string, start: number, slots: readonly PhraseSlot[]): boolean {
  let cursor = start;
  for (const slot of slots) {
    if (slot.sepBefore) {
      if (!label.startsWith(slot.sepBefore, cursor)) return false;
      cursor += slot.sepBefore.length;
    }
    if (label.startsWith(slot.typed, cursor)) {
      cursor += slot.typed.length;
      continue;
    }
    let matchedSingular = false;
    for (const singular of slot.singulars) {
      if (label.startsWith(singular, cursor) && !isWordCharAt(label, cursor + singular.length)) {
        cursor += singular.length;
        matchedSingular = true;
        break;
      }
    }
    if (!matchedSingular) return false;
  }
  return true;
}

/**
 * The tier test for one search over `words`, whitespace-free tokens as `search()` splits a
 * query. The returned function ranks a dataset from its label, folded by
 * {@link foldSearchText}, and its code, never its breadcrumb, so every TOC placement of a
 * code ranks alike. The phrase is the words joined by single spaces and folded the same way;
 * it must start where no letter or digit precedes it, so "employment rate" is not found
 * inside "Unemployment rate". When `singularsByWord` supplies allowed singulars for any word,
 * tiers 0 and 1 accept those whole-word singulars alongside typed matches.
 */
export function searchTierOf(
  words: readonly string[],
  singularsByWord?: ReadonlyMap<string, readonly string[]>,
  singularCodes = true,
): (foldedLabel: string, code: string) => SearchTier {
  const distinct = [...new Set(words.map(foldForMatch))];
  const hasSingulars =
    singularsByWord !== undefined &&
    distinct.some((word) => (singularsByWord.get(word)?.length ?? 0) > 0);
  if (!hasSingulars) {
    const phrase = foldSearchText(words.join(' '));
    return (label, code) => {
      if (occursAtWordStart(label, phrase)) return 0;
      const lowerCode = code.toLowerCase();
      return distinct.every((word) => label.includes(word) || lowerCode.includes(word)) ? 1 : 2;
    };
  }

  const slots: PhraseSlot[] = [];
  for (const raw of words) {
    const folded = foldForMatch(raw);
    const typed = foldSearchText(raw);
    if (!typed) continue;
    const prev = slots.at(-1);
    const sepBefore =
      prev === undefined
        ? ''
        : foldSearchText(`${prev.typed} ${typed}`).length === prev.typed.length + typed.length
          ? ''
          : ' ';
    slots.push({
      typed,
      singulars: singularsByWord.get(folded) ?? [],
      sepBefore,
    });
  }
  const [firstSlot] = slots;
  if (!firstSlot) return () => 0;
  const anchor =
    firstSlot.singulars.length === 0
      ? firstSlot.typed
      : commonPrefix([firstSlot.typed, ...firstSlot.singulars]);
  const firstIsWord = isWordCharAt(anchor, 0);
  const minLength = slots.reduce(
    (sum, slot) =>
      sum +
      slot.sepBefore.length +
      Math.min(slot.typed.length, ...slot.singulars.map((s) => s.length)),
    0,
  );

  const matchesPhrase = (label: string): boolean => {
    if (label.length < minLength) return false;
    if (!anchor) {
      for (let pos = 0; pos <= label.length - minLength; pos++) {
        if (!continuesWord(label, pos) && matchPhraseSlotsAt(label, pos, slots)) return true;
      }
      return false;
    }
    let pos = 0;
    while (pos <= label.length - minLength) {
      const at = label.indexOf(anchor, pos);
      if (at === -1) return false;
      if (!continuesWord(label, at) && matchPhraseSlotsAt(label, at, slots)) return true;
      pos = advancePastWordRun(label, at, firstIsWord);
    }
    return false;
  };

  return (label, code) => {
    if (matchesPhrase(label)) return 0;
    const lowerCode = code.toLowerCase();
    return distinct.every((word) => {
      const sings = singularsByWord.get(word);
      return (
        matchesTokenText(label, word, sings) ||
        matchesTokenText(lowerCode, word, singularCodes ? sings : undefined)
      );
    })
      ? 1
      : 2;
  };
}

/**
 * Rewritten matched query string(s) for a singular-retry result set, naming only the
 * singular candidate(s) that actually matched at least one returned dataset. Preserves
 * query order and {@link singularsOf} candidate preference order.
 */
function matchedSingularQueriesOf(
  distinct: readonly string[],
  singularsByToken: ReadonlyMap<string, readonly string[]>,
  usedSets: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const usedByToken = new Map<string, string[]>();
  const duals: Array<{ forms: string[]; token: string }> = [];
  for (const token of distinct) {
    const used = usedSets.get(token);
    const candidates = used && singularsByToken.get(token);
    if (!candidates) continue;
    const forms = candidates.filter((singular) => used.has(singular));
    if (forms.length === 0) continue;
    usedByToken.set(token, forms);
    if (forms.length > 1) duals.push({ forms, token });
  }
  const [singleDual] = duals;
  if (duals.length === 1 && singleDual) {
    return singleDual.forms.map((form) =>
      distinct
        .map((token) =>
          token === singleDual.token ? form : (usedByToken.get(token)?.[0] ?? token),
        )
        .join(' '),
    );
  }
  return [distinct.map((token) => usedByToken.get(token)?.join('/') ?? token).join(' ')];
}

/** Union label flag arrays when a token matched multiple singular candidates on a dataset. */
function unionFlags(flagSets: readonly Uint8Array[]): Uint8Array {
  const [first, ...rest] = flagSets;
  if (!first) return new Uint8Array(0);
  if (rest.length === 0) return first;
  const merged = new Uint8Array(first);
  for (const next of rest) {
    for (let j = 0; j < next.length; j++) {
      if (next[j] === 1) merged[j] = 1;
    }
  }
  return merged;
}

/** One dataset's text as search reads it ({@link foldSearchText}). */
interface SearchText {
  /** Only descriptive text can supply a singular when broadening a successful search. */
  description: string;
  /** The label alone, which the tier test reads. */
  label: string;
  /** Label, breadcrumb, and code, which matching reads. */
  text: string;
}

/**
 * Keep the first qualifying placement of each code. During expansion the literal
 * pass already claimed its codes, including any whose first placement needed a
 * singular. Never disclose forms used only on discarded placements.
 */
function singularPlacements(
  entries: TocEntry[],
  texts: (SearchText | undefined)[],
  words: string[],
  forms: ReadonlyMap<string, string[]>,
  literalCodes?: Set<string>,
) {
  const seen = literalCodes ?? new Set<string>();
  const used = new Map<string, Set<string>>();
  const placements: number[] = [];
  const hits: Array<[string, string]> = [];
  rows: for (const [i, e] of entries.entries()) {
    const row = texts[i];
    if (!row || seen.has(e.code)) continue;
    hits.length = 0;
    for (const word of words) {
      if (row.text.includes(word)) continue;
      const hit = forms
        .get(word)
        ?.find((s) => occursAsWholeWord(literalCodes ? row.description : row.text, s));
      if (!hit) continue rows;
      hits.push([word, hit]);
    }
    seen.add(e.code);
    placements.push(i);
    for (const [word, hit] of hits) {
      const matches = used.get(word) ?? new Set<string>();
      used.set(word, matches.add(hit));
    }
  }
  return { placements, used };
}

/** Parsed TOC held in memory until its TTL expires and the next call refreshes it. */
interface TocCache {
  /** Map from code → entry index for O(1) lookup. */
  codeIndex: Map<string, number>;
  /**
   * Set when the Comext dataflow list could not be merged: the epoch ms after which
   * the next catalogue call retries the merge. `entries` then holds the TOC alone, so
   * the retry merges onto them without re-fetching the TOC.
   */
  comextRetryAt?: number;
  /** The TOC plus the merged Comext dataflows. */
  entries: TocEntry[];
  loadedAt: Date;
  /** Search text per entry, indexed like `entries` — built by the snapshot's first search. */
  searchText?: (SearchText | undefined)[];
}

/** What `countWithoutEachWord` finds for a query that matched nothing; each field is omitted when empty. */
interface BlockingWords {
  allWordsUnmatched?: true;
  unmatchedWords?: string[];
  unmatchedWordsPartial?: true;
  valuesSearched?: true;
  wordRemovalCounts?: Array<{ totalMatches: number; word: string }>;
}

interface SearchResult extends BlockingWords {
  catalogueLoadedAt?: string;
  comextListMissing?: boolean;
  datasets: DatasetResult[];
  expansion?: { count: number; singulars: string[] };
  matchedSingularQueries?: string[];
  matchedThroughValues?: true;
  nextCursor?: string;
  totalMatches: number;
  undisseminatedCodes?: string[];
  valuesNotSearched?: ValuesNotSearched;
}

/** The dimension value index and its loading state. */
interface ValueIndexSlot {
  /** Consecutive failed loads, which set the backoff before the next. */
  failures: number;
  /** The index in service: the last one that loaded, kept through a failed refresh. */
  index?: DimensionValueIndex;
  /** The load in flight. It settles without rejecting. */
  loading?: Promise<void>;
  /** Epoch ms before which no load starts after a failure; 0 once one succeeds. */
  retryAt: number;
}

/** A dataset found through dimension values, with what ranks it. */
interface ValueRow {
  dataset: number;
  /** Its TOC placement whose text matched the most query words. */
  i: number;
  /** Bit k set: query word k was found only in a dimension value label. */
  through: number;
}

/** Why a search that matched no catalogue text did not read dimension values. */
export type ValuesNotSearched = 'index_unavailable' | 'too_many_words';

/** The number of set bits of a mask of query words. */
function wordCount(mask: number): number {
  let count = 0;
  for (let rest = mask; rest !== 0; rest &= rest - 1) count += 1;
  return count;
}

export class EurostatCatalogueService {
  private cache: TocCache | undefined;
  /** Shared in-flight refresh so concurrent callers past the TTL trigger one fetch. */
  private refresh: Promise<TocCache> | undefined;
  /** Shared in-flight retry of a failed Comext merge. */
  private remerge: Promise<TocCache> | undefined;
  /**
   * Epoch ms before which a stale cache is served without re-attempting a failed refresh.
   * Non-zero exactly while the last refresh attempt failed, so the cache in service is one
   * past its TTL that the refresh could not replace.
   */
  private refreshRetryAt = 0;
  /**
   * The dimension value index a search that matches no catalogue text reads. Undefined until
   * a TOC load starts the first index load.
   */
  private valueIndex: ValueIndexSlot | undefined;

  // config and storage accepted to match the standard service init pattern;
  // this service uses only the Eurostat public API and per-request config.
  // biome-ignore lint/complexity/noUselessConstructor: standard init pattern
  constructor(_config: AppConfig, _storage: StorageService) {}

  /**
   * Ensure a usable TOC is loaded. A cache younger than the configured TTL is
   * reused as-is; past the TTL one refresh runs and concurrent callers share it.
   * A failed refresh keeps serving the last known-good cache and holds off the
   * next attempt for `REFRESH_RETRY_COOLDOWN_MS`, so an outage does not make
   * every catalogue call pay a full retry-and-backoff cycle. Only a cold-start
   * failure surfaces to the caller, and that path retries on the next call.
   *
   * A catalogue whose Comext merge failed is served as-is until its retry time,
   * then the next call retries the merge alone; that retry never fails the call.
   *
   * Both loads are shared, so they run without a caller's signal, bounded by their
   * timeouts: a caller that cancels stops waiting without failing the others,
   * caching a failure, or postponing the merge.
   */
  private ensureLoaded(ctx: Context): Promise<TocCache> {
    return awaitShared(ctx.signal, () => this.loadShared(ctx));
  }

  private async loadShared(ctx: Context): Promise<TocCache> {
    if (this.valueIndex) this.loadValueIndex(this.valueIndex);
    const cached = this.cache;
    const now = Date.now();
    if (
      cached &&
      (now - cached.loadedAt.getTime() < getServerConfig().tocCacheTtlMs ||
        now < this.refreshRetryAt)
    ) {
      return cached.comextRetryAt !== undefined && now >= cached.comextRetryAt
        ? this.retryComextMerge(cached, ctx)
        : cached;
    }

    this.refresh ??= this.fetchAndParseToc(ctx)
      .then((fresh) => {
        this.cache = fresh;
        this.refreshRetryAt = 0;
        return fresh;
      })
      .catch((error: unknown) => {
        this.refreshRetryAt = Date.now() + REFRESH_RETRY_COOLDOWN_MS;
        throw error;
      })
      .finally(() => {
        this.refresh = undefined;
      });

    if (!cached) return this.refresh;

    try {
      return await this.refresh;
    } catch (error) {
      ctx.log.warning('Eurostat TOC refresh failed — serving the last loaded catalogue', {
        error: error instanceof Error ? error.message : String(error),
        loadedAt: cached.loadedAt.toISOString(),
        retryAfterMs: REFRESH_RETRY_COOLDOWN_MS,
      });
      return cached;
    }
  }

  /**
   * Fetch the TOC and the Comext dataflow list together, and merge them.
   *
   * Only the TOC is required. A Comext list that fails to load leaves the catalogue
   * answering from the TOC alone: the failure is logged, and the merge is retried
   * after `REFRESH_RETRY_COOLDOWN_MS` without re-fetching the TOC.
   *
   * Every TOC load also starts the dimension value index load, which nothing awaits.
   */
  private async fetchAndParseToc(ctx: Context): Promise<TocCache> {
    this.valueIndex ??= { failures: 0, retryAt: 0 };
    this.loadValueIndex(this.valueIndex);
    const comext = this.fetchComextFlows(ctx).then(
      (flows) => ({ flows }),
      (error: unknown) => ({ error }),
    );
    const tocEntries = await this.fetchTocEntries(ctx);
    const loaded = await comext;
    if ('flows' in loaded) return this.buildCache(tocEntries, loaded.flows, new Date());
    this.logComextFailure(loaded.error, ctx);
    return this.buildCache(tocEntries, undefined, new Date());
  }

  /** Retry a failed Comext merge onto the TOC already held; concurrent callers share it. */
  private retryComextMerge(cached: TocCache, ctx: Context): Promise<TocCache> {
    this.remerge ??= this.fetchComextFlows(ctx)
      .then(
        (flows) => {
          const merged = this.buildCache(cached.entries, flows, cached.loadedAt);
          if (this.cache === cached) this.cache = merged;
          return merged;
        },
        (error: unknown) => {
          this.logComextFailure(error, ctx);
          cached.comextRetryAt = Date.now() + REFRESH_RETRY_COOLDOWN_MS;
          return cached;
        },
      )
      .finally(() => {
        this.remerge = undefined;
      });
    return this.remerge;
  }

  private logComextFailure(error: unknown, ctx: Context): void {
    ctx.log.warning(
      'Comext dataflow list unavailable — search and browse answer from the TOC alone',
      {
        error: error instanceof Error ? error.message : String(error),
        retryAfterMs: REFRESH_RETRY_COOLDOWN_MS,
      },
    );
  }

  /**
   * Start a dimension value index load unless one is in flight, a failed load's backoff has
   * not elapsed, or the index in service is younger than the TOC's TTL. Catalogue calls never
   * wait for it: the load runs detached from the calling request and its trace, logs to the
   * server log, and settles into the slot. A failure keeps the previous index in service and
   * holds off the next attempt for `REFRESH_RETRY_COOLDOWN_MS`, doubling with each failure in
   * a row up to the TOC's TTL.
   */
  private loadValueIndex(slot: ValueIndexSlot): void {
    const now = Date.now();
    const { tocCacheTtlMs } = getServerConfig();
    if (slot.loading || now < slot.retryAt) return;
    if (slot.index && now - slot.index.loadedAt < tocCacheTtlMs) return;

    const context = requestContextService.createRequestContext({
      operation: 'loadDimensionValueIndex',
    });
    slot.loading = runDetached(() => fetchDimensionValueIndex(context))
      .then(
        (index) => {
          slot.index = index;
          slot.failures = 0;
          slot.retryAt = 0;
          logger.info('Dimension value index loaded', withExtra(context, index.size));
        },
        (error: unknown) => {
          slot.failures += 1;
          const retryAfterMs = Math.min(
            REFRESH_RETRY_COOLDOWN_MS * 2 ** (slot.failures - 1),
            tocCacheTtlMs,
          );
          slot.retryAt = Date.now() + retryAfterMs;
          logger.warning(
            slot.index
              ? 'Dimension value index refresh failed — the previous index stays in service'
              : 'Dimension value index unavailable — searches that match no catalogue text do not read dimension values',
            withExtra(context, {
              error: error instanceof Error ? error.message : String(error),
              failures: slot.failures,
              retryAfterMs,
            }),
          );
        },
      )
      .finally(() => {
        delete slot.loading;
      });
  }

  /**
   * Assemble a catalogue snapshot. `flows` undefined means the Comext list failed to
   * load, which arms the merge retry. `loadedAt` is the TOC's load time — the TTL and
   * the cursor generation both key on it. A later merge only appends entries, and
   * `search()` pages entries appended after a walk began behind the ones it began over, so
   * a cursor paged over the TOC alone still pages every match once.
   */
  private buildCache(
    tocEntries: TocEntry[],
    flows: SdmxDataflowSummary[] | undefined,
    loadedAt: Date,
  ): TocCache {
    const entries = flows ? this.mergeComextFlows(tocEntries, flows) : tocEntries;
    return {
      entries,
      codeIndex: this.buildCodeIndex(entries),
      loadedAt,
      ...(!flows && { comextRetryAt: Date.now() + REFRESH_RETRY_COOLDOWN_MS }),
    };
  }

  /** The Comext host's dataflow list — the `DS-*` collections the TOC does not carry. */
  private async fetchComextFlows(ctx: Context): Promise<SdmxDataflowSummary[]> {
    const { comextBaseUrl, requestTimeoutMs } = getServerConfig();
    const fetchCtx = withExtra(ctx, { endpoint: 'comext-dataflows' });
    const text = await withRetry(
      async ({ signal }) => {
        const response = await fetchWithTimeout(
          `${comextBaseUrl}/sdmx/2.1/dataflow/ESTAT`,
          requestTimeoutMs,
          fetchCtx,
          { signal },
        );
        return response.text();
      },
      {
        operation: 'fetchComextFlows',
        context: fetchCtx,
        maxRetries: 0,
        deadlineMs: requestTimeoutMs,
      },
    );
    const flows = parseSdmxDataflowList(text);
    // An empty list is a broken answer, not an empty host: merging it would report every
    // DS-* code as undisseminated, so it is retried like any other failure.
    if (flows.length === 0) throw new Error('The Comext dataflow list listed no dataflows');
    ctx.log.info('Comext dataflow list loaded', { dataflowCount: flows.length });
    return flows;
  }

  /**
   * Append the Comext dataflows to the TOC as datasets, each under the folder its
   * collection maps to in {@link COMEXT_FOLDERS}. A folder is created only when a
   * dataflow lands in it, and is parented to its TOC folder — or to the first root
   * when the TOC no longer carries that folder. Merged entries carry `lastUpdated`
   * in the TOC's `dd.mm.yyyy` form and no period coverage or observation count,
   * which the Comext list does not publish.
   */
  private mergeComextFlows(tocEntries: TocEntry[], flows: SdmxDataflowSummary[]): TocEntry[] {
    const entries = [...tocEntries];
    const firstRoot = entries.findIndex((e) => e.depth === 0 && e.type === 'folder');
    const folderIndex = new Map<string, number>();

    const folderFor = (flow: SdmxDataflowSummary): number => {
      const stem = /([a-z0-9_]+?)(?:_sims|_esms)?\.htm$/i.exec(flow.esmsUrl ?? '')?.[1] ?? '';
      const known = COMEXT_FOLDERS[stem];
      const code = known ? stem : COMEXT_OTHER_FOLDER.code;
      const existing = folderIndex.get(code);
      if (existing !== undefined) return existing;

      const tocParent = known
        ? entries.findIndex((e) => e.code === known.parent && e.type === 'folder')
        : -1;
      const parent = tocParent >= 0 ? tocParent : firstRoot;
      entries.push({
        code,
        label: known?.label ?? COMEXT_OTHER_FOLDER.label,
        type: 'folder',
        depth: (entries[parent]?.depth ?? -1) + 1,
        parentIndex: parent,
      });
      folderIndex.set(code, entries.length - 1);
      return entries.length - 1;
    };

    for (const flow of flows) {
      const parentIndex = folderFor(flow);
      const lastUpdated = flow.lastUpdated && toTocDate(flow.lastUpdated);
      entries.push({
        code: flow.id,
        label: flow.label,
        type: 'dataset',
        depth: (entries[parentIndex]?.depth ?? 0) + 1,
        parentIndex,
        ...(lastUpdated && { lastUpdated }),
      });
    }
    return entries;
  }

  private async fetchTocEntries(ctx: Context): Promise<TocEntry[]> {
    const { baseUrl, requestTimeoutMs } = getServerConfig();
    const fetchCtx = withExtra(ctx, { endpoint: 'toc' });
    ctx.log.info('Fetching Eurostat TOC');

    const text = await withRetry(
      async ({ signal }) => {
        const response = await fetchWithTimeout(
          `${baseUrl}/catalogue/toc/txt?lang=en`,
          requestTimeoutMs,
          fetchCtx,
          { signal },
        );
        const body = await response.text();
        if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(body)) {
          throw serviceUnavailable(
            'Eurostat TOC returned HTML instead of TSV — likely rate-limited or temporarily unavailable.',
          );
        }
        return body;
      },
      { operation: 'fetchToc', context: fetchCtx, baseDelayMs: 1000, deadlineMs: requestTimeoutMs },
    ).catch((error: unknown) => {
      // The load is shared and runs without a caller's signal, so nothing here is a cancellation.
      const outage = upstreamOutage(
        error,
        "Eurostat's catalogue endpoint",
        'the table-of-contents read',
        {},
      );
      if (outage) throw outage;
      // The TOC URL carries no caller input, so any other HTTP status is a fault on Eurostat's side too.
      const status = error instanceof McpError ? error.data?.status : undefined;
      if (typeof status === 'number') {
        throw serviceUnavailable(
          `Eurostat's catalogue endpoint answered HTTP ${status} to the table-of-contents read.`,
          // 408 and 429 are transient however long they last; any other status repeats until Eurostat changes it.
          { reason: 'upstream_fault', status, retryable: status === 408 || status === 429 },
          { cause: error },
        );
      }
      throw error;
    });

    const entries = this.parseToc(text);
    ctx.log.info('TOC loaded', { entryCount: entries.length });
    return entries;
  }

  /**
   * Index code → entry position, keeping the FIRST placement of a code filed more than once.
   *
   * Eurostat files some folder codes under several TOC branches — a "Cross cutting topics"
   * tree re-files part of the primary "Database by themes" tree under other groupings, and
   * a few survey folders are relisted per wave within the primary tree itself. Keeping the
   * last placement made the earlier branch unreachable by code, and the earlier branch never
   * lists fewer children than the ones it shadows. First-wins is the same
   * canonical-placement rule `search()` applies to duplicate dataset codes.
   */
  private buildCodeIndex(entries: TocEntry[]): Map<string, number> {
    const codeIndex = new Map<string, number>();
    entries.forEach((e, i) => {
      if (!codeIndex.has(e.code)) codeIndex.set(e.code, i);
    });
    return codeIndex;
  }

  /**
   * Parse the TSV TOC format.
   * Header: title, code, type, last update of data, last table structure change,
   *         data start, data end, values (datasets only — 7 vs 8 cols).
   * Title column uses 4 spaces per depth level as indentation.
   */
  private parseToc(text: string): TocEntry[] {
    const lines = text.split('\n');
    const entries: TocEntry[] = [];
    // Stack of [depth, entryIndex] for tracking parent relationships.
    const depthStack: Array<{ depth: number; index: number }> = [];

    for (const line of lines) {
      if (!line.trim()) continue;

      // Split tab-separated fields. Each non-numeric field is double-quoted.
      const cols = line.split('\t');
      if (cols.length < 7) continue;

      // Destructure after length guard — all indices 0-6 are safe
      const [col0, col1, col2, col3, , col5, col6] = cols;
      const rawTitle = col0 ? this.unquote(col0) : '';
      if (!rawTitle) continue;

      const code = col1 ? this.unquote(col1) : '';
      const typeRaw = col2 ? this.unquote(col2) : '';

      // Skip header row
      if (code === 'code' || !code) continue;

      const type = this.parseType(typeRaw);
      const depth = this.measureDepth(rawTitle);
      const label = rawTitle.trimStart();

      // Resolve parent index from the depth stack
      while (depthStack.length > 0) {
        const top = depthStack[depthStack.length - 1];
        if (top === undefined || top.depth < depth) break;
        depthStack.pop();
      }
      const stackTop = depthStack[depthStack.length - 1];
      const parentIndex = stackTop?.index ?? -1;

      // A folder row holds " " in every empty column, so each one is trimmed before the presence check.
      const lastUpdated = col3 ? this.unquote(col3).trim() || undefined : undefined;
      const dataStart = col5 ? this.unquote(col5).trim() || undefined : undefined;
      const dataEnd = col6 ? this.unquote(col6).trim() || undefined : undefined;

      // 8th column (index 7) is obs count — only present for datasets/tables
      let obsCount: number | undefined;
      const col7 = cols[7];
      if (cols.length >= 8 && col7) {
        const raw = col7.trim();
        if (raw) {
          const n = parseInt(raw, 10);
          if (!Number.isNaN(n)) obsCount = n;
        }
      }

      const entry: TocEntry = {
        label,
        code,
        type,
        depth,
        parentIndex,
        ...(lastUpdated && { lastUpdated }),
        ...(dataStart && { dataStart }),
        ...(dataEnd && { dataEnd }),
        ...(obsCount !== undefined && { obsCount }),
      };

      const idx = entries.length;
      entries.push(entry);
      depthStack.push({ depth, index: idx });
    }

    return entries;
  }

  private unquote(s: string): string {
    const t = s.trimEnd();
    const trimmed = t.trimStart();
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      // Preserve leading spaces — they encode depth (4 spaces per level)
      const leading = t.slice(0, t.length - trimmed.length);
      return leading + trimmed.slice(1, -1);
    }
    return t;
  }

  private measureDepth(title: string): number {
    let spaces = 0;
    for (const c of title) {
      if (c === ' ') spaces++;
      else break;
    }
    return Math.floor(spaces / 4);
  }

  private parseType(raw: string): 'dataset' | 'table' | 'folder' {
    if (raw === 'dataset') return 'dataset';
    if (raw === 'table') return 'table';
    return 'folder';
  }

  /**
   * Build a breadcrumb path from root to a given entry (exclusive of the entry itself).
   */
  private buildPath(entries: TocEntry[], entryIndex: number): string[] {
    const path: string[] = [];
    let current: TocEntry | undefined = entries[entryIndex];
    while (current !== undefined && current.parentIndex >= 0) {
      const parent = entries[current.parentIndex];
      if (parent === undefined) break;
      path.unshift(parent.label);
      current = parent;
    }
    return path;
  }

  /** Return indexes of entries satisfying a predicate. */
  private indexesWhere(entries: TocEntry[], pred: (e: TocEntry) => boolean): number[] {
    return entries.reduce<number[]>((acc, e, i) => {
      if (pred(e)) acc.push(i);
      return acc;
    }, []);
  }

  /**
   * Find the top-level theme folders — the depth-1 children of every depth-0
   * folder root. The live TOC can carry more than one depth-0 root (e.g.
   * "Database by themes" plus a separate "Cross cutting topics" block), so we
   * union the children of all of them, in root order, to keep every top-level
   * theme reachable from a root-level browse.
   */
  private findRootChildren(entries: TocEntry[]): number[] {
    const rootIdxs = this.indexesWhere(entries, (e) => e.depth === 0 && e.type === 'folder');
    if (rootIdxs.length === 0) {
      return this.indexesWhere(entries, (e) => e.depth === 0);
    }
    return rootIdxs.flatMap((rootIdx) =>
      this.indexesWhere(entries, (e) => e.parentIndex === rootIdx),
    );
  }

  /**
   * `catalogueLoadedAt` while a failed refresh keeps an expired catalogue in service — on the
   * call whose refresh failed and through the cooldown after it.
   */
  private staleness(toc: TocCache): { catalogueLoadedAt?: string } {
    return this.refreshRetryAt === 0 ? {} : { catalogueLoadedAt: toc.loadedAt.toISOString() };
  }

  /**
   * Get immediate children of a folder code, or root theme folders if code is undefined.
   *
   * A code filed under more than one branch resolves to its first placement (see
   * `buildCodeIndex`); the breadcrumbs of the branches not taken are returned as
   * `otherPlacements` so the caller can see that the code was ambiguous and which
   * alternatives exist.
   *
   * While the Comext list is not merged, a browse of a folder its collections file under
   * reports `comextListMissing`, and a Comext folder or `DS-*` code fails `not_found` with
   * `comextListMissing` in its data rather than as an unknown code. `catalogueLoadedAt`
   * marks a catalogue a failed refresh could not replace, on the listing and in the data
   * of a `not_found`.
   */
  async browse(
    themeCode: string | undefined,
    ctx: Context,
  ): Promise<{
    catalogueLoadedAt?: string;
    comextListMissing?: boolean;
    items: BrowseItem[];
    otherPlacements?: string[][];
    parentPath: string[];
    themeCode?: string;
  }> {
    const toc = await this.ensureLoaded(ctx);
    const comextListMissing = toc.comextRetryAt !== undefined;

    if (!themeCode) {
      const childIndexes = this.findRootChildren(toc.entries);
      const items = childIndexes.flatMap((i) => {
        const item = this.toBrowseItem(toc.entries, i);
        return item ? [item] : [];
      });
      return { items, parentPath: [], ...this.staleness(toc) };
    }

    let folderIdxMaybe = toc.codeIndex.get(themeCode);
    if (folderIdxMaybe === undefined) {
      const folded = themeCode.toLowerCase();
      for (const [code, index] of toc.codeIndex) {
        if (code.toLowerCase() === folded) {
          folderIdxMaybe = index;
          break;
        }
      }
    }
    const folderEntry = folderIdxMaybe !== undefined ? toc.entries[folderIdxMaybe] : undefined;
    if (folderIdxMaybe === undefined || folderEntry === undefined) {
      if (
        comextListMissing &&
        (Object.hasOwn(COMEXT_FOLDERS, themeCode.toLowerCase()) ||
          themeCode.toLowerCase() === COMEXT_OTHER_FOLDER.code ||
          DS_CODE_TOKEN.test(themeCode.toLowerCase()))
      ) {
        throw notFound(
          `Theme "${themeCode}" comes from the Comext dataflow list, which could not be loaded, so it is not in the catalogue right now.`,
          { reason: 'not_found', themeCode, comextListMissing: true, ...this.staleness(toc) },
        );
      }
      throw notFound(`Theme "${themeCode}" is not in the Eurostat catalogue.`, {
        reason: 'not_found',
        themeCode,
        ...this.staleness(toc),
      });
    }
    themeCode = folderEntry.code;
    if (folderEntry.type !== 'folder') {
      throw validationError(
        `Theme code "${themeCode}" identifies a ${folderEntry.type} entry, not a folder.`,
        { reason: 'not_a_folder', themeCode, entryType: folderEntry.type },
      );
    }
    const childIndexes = this.indexesWhere(toc.entries, (e) => e.parentIndex === folderIdxMaybe);

    const items = childIndexes.flatMap((i) => {
      const item = this.toBrowseItem(toc.entries, i);
      return item ? [item] : [];
    });
    const parentPath = this.buildPath(toc.entries, folderIdxMaybe);
    parentPath.push(folderEntry.label);

    const otherPlacements = this.indexesWhere(
      toc.entries,
      (e) => e.code === themeCode && e.type === 'folder',
    )
      .filter((i) => i !== folderIdxMaybe)
      .map((i) => {
        const path = this.buildPath(toc.entries, i);
        path.push(toc.entries[i]?.label ?? themeCode);
        return path;
      });

    return {
      items,
      parentPath,
      themeCode,
      ...(otherPlacements.length > 0 && { otherPlacements }),
      ...(comextListMissing && COMEXT_PARENT_FOLDERS.has(themeCode) && { comextListMissing }),
      ...this.staleness(toc),
    };
  }

  private toBrowseItem(entries: TocEntry[], index: number): BrowseItem | undefined {
    const e: TocEntry | undefined = entries[index];
    if (!e) return;
    const hasChildren = e.type === 'folder' && entries.some((c) => c.parentIndex === index);
    return {
      code: e.code,
      label: e.label,
      type: e.type,
      hasChildren,
      ...(e.dataStart && { dataStart: e.dataStart }),
      ...(e.dataEnd && { dataEnd: e.dataEnd }),
      ...(e.lastUpdated && { lastUpdated: e.lastUpdated }),
      ...(e.obsCount !== undefined && { obsCount: e.obsCount }),
    };
  }

  /**
   * Decode a search cursor and confirm it belongs to this search. Malformed,
   * cross-query and superseded-snapshot cursors are rejected identically —
   * the caller's recovery is the same in all three cases, and the cursor is
   * opaque, so telling them apart would only describe its internal shape. `entryCount`,
   * the snapshot's length when the walk began, can be no more than its length now.
   * `valueIndex`, present on a walk over rows found through dimension values, is checked
   * once `search()` knows which rows it pages.
   */
  private decodeSearchCursor(
    cursor: string,
    queryKey: string,
    generation: number,
    entryCount: number,
    ctx: Context,
  ): PaginationState & { entryCount: number; singular: boolean } {
    try {
      const state = decodeCursor(cursor, ctx);
      const walked = state.entryCount;
      if (
        state.query === queryKey &&
        state.generation === generation &&
        typeof walked === 'number' &&
        Number.isInteger(walked) &&
        walked >= 0 &&
        walked <= entryCount &&
        (state.singular === undefined || state.singular === true)
      ) {
        return { ...state, entryCount: walked, singular: state.singular === true };
      }
    } catch {
      // Undecodable cursor — same rejection as one that decodes but does not match.
    }
    throw invalidCursor();
  }

  /** One search result row for the TOC placement `entries[i]`. */
  private toDatasetResult(entries: TocEntry[], e: TocEntry, i: number): DatasetResult {
    return {
      code: e.code,
      label: e.label,
      type: e.type as 'dataset' | 'table',
      ...(e.dataStart && { dataStart: e.dataStart }),
      ...(e.dataEnd && { dataEnd: e.dataEnd }),
      ...(e.lastUpdated && { lastUpdated: e.lastUpdated }),
      ...(e.obsCount !== undefined && { obsCount: e.obsCount }),
      themePath: this.buildPath(entries, i),
    };
  }

  /**
   * Each dataset's search text, indexed like `entries`. Folders, which search never
   * returns, are undefined.
   */
  private buildSearchText(entries: TocEntry[]): (SearchText | undefined)[] {
    const texts: (SearchText | undefined)[] = [];
    for (const [i, e] of entries.entries()) {
      if (e.type === 'folder') {
        texts.push(undefined);
        continue;
      }
      const text = foldSearchText(`${e.label} ${this.buildPath(entries, i).join(' ')} ${e.code}`);
      texts.push({
        label: foldSearchText(e.label),
        text,
        description: text.slice(0, -e.code.length),
      });
    }
    return texts;
  }

  /**
   * Evaluate every removal together, at most once per search pass. A literal
   * catalogue hit proceeds to cleaned matching, but a value or singular fallback
   * on the original punctuation wins outright. Only literal marks inform the
   * dead-word diagnostics, even when a retry supplies the count.
   */
  private removalHints(
    query: string,
    normalized: boolean,
    toc: TocCache,
    texts: (SearchText | undefined)[],
    marksByToken: Map<string, Uint8Array | undefined>,
  ): BlockingWords {
    const raw = new Map<string, string[]>();
    const seen = new Set<string>();
    for (const word of query.split(/\s+/)) {
      const pieces = foldForMatch(word).split(/\s+/).filter(Boolean);
      const key = pieces.join(' ');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      raw.set(word, pieces);
    }
    const tally = (clean: boolean) => {
      const words = new Map<string, string | undefined>();
      for (const [word, pieces] of raw) {
        for (const token of new Set(clean ? pieces.map(cleanToken).filter(Boolean) : pieces)) {
          // A token shared by two distinct spellings survives either removal.
          words.set(token, words.has(token) ? undefined : word);
        }
      }
      const literal = new Set<string>();
      const counts = new Map<string, number>();
      if (words.size < 2 || raw.size < 2) return { literal, counts, hints: {} };
      const index = this.valueIndex?.index;
      const values =
        index && words.size <= MAX_VALUE_SEARCH_WORDS ? { index, marksByToken } : undefined;
      const { wordRemovalCounts, ...hints } = this.countWithoutEachWord(
        toc,
        texts,
        words,
        literal,
        false,
        values,
      );
      for (const { word, totalMatches } of wordRemovalCounts ?? []) counts.set(word, totalMatches);
      if ([...words.keys()].some((token) => singularsOf(token).length)) {
        const retry = this.countWithoutEachWord(toc, texts, words, new Set(), true, values);
        for (const { word, totalMatches } of retry.wordRemovalCounts ?? []) {
          if (!counts.has(word)) counts.set(word, totalMatches);
        }
      }
      return { literal, counts, hints };
    };
    const effective = tally(normalized);
    const original = normalized ? tally(false) : undefined;
    const wordRemovalCounts = [];
    for (const word of raw.keys()) {
      if (normalized && !raw.get(word)?.some(cleanToken)) continue;
      const fallback =
        original && !original.literal.has(word) ? original.counts.get(word) : undefined;
      const totalMatches = fallback ?? effective.counts.get(word);
      if (totalMatches) wordRemovalCounts.push({ word, totalMatches });
    }
    return { ...effective.hints, ...(wordRemovalCounts.length > 0 && { wordRemovalCounts }) };
  }

  /**
   * For a query that matched nothing, the words whose removal alone finds matches, with
   * that count (`wordRemovalCounts`), and the words no searched text contains at all
   * (`unmatchedWords`, with `allWordsUnmatched` when that is every word), each in query
   * order and each omitted when empty. `words` maps each distinct token to the word as
   * typed. One pass: a placement missing exactly one word rescues its code for that
   * word, and a code counts once per word whichever placement rescued it — so each count
   * equals the `totalMatches` of the same search without that word.
   *
   * When `valueSearch` is provided (the value-label pass ran, so `words.size <=
   * MAX_VALUE_SEARCH_WORDS`), the pass also evaluates dimension value labels via
   * {@link DimensionValueIndex.matchedMask}: a word's removal count keeps its catalogue
   * count whenever positive and otherwise uses its value-pass TOC dataset count, and a
   * word is unmatched only when no TOC dataset matches it in catalogue text or value
   * labels. Otherwise, `unmatchedWords` is drawn from the first
   * {@link MAX_UNMATCHED_WORD_CHECKS} distinct words and `unmatchedWordsPartial` flags a
   * later word held by no text the pass read.
   */
  private countWithoutEachWord(
    toc: TocCache,
    texts: (SearchText | undefined)[],
    words: Map<string, string | undefined>,
    literal: Set<string>,
    retry: boolean,
    valueSearch?: {
      index: DimensionValueIndex;
      marksByToken: Map<string, Uint8Array | undefined>;
    },
  ): BlockingWords {
    const allowed = retry
      ? new Map([...words.keys()].map((token) => [token, singularsOf(token)]))
      : catalogueSingulars([...words.keys()]);
    if (valueSearch) {
      return this.countWithoutEachWordWithValues(
        toc,
        texts,
        words,
        valueSearch.index,
        valueSearch.marksByToken,
        allowed,
        literal,
        retry,
      );
    }
    const tokens = [...words.keys()];
    const rescued = new Map<string, Set<string>>();
    /** The words checked against every text, while no text read so far holds them. */
    const unmatched = new Set(tokens.slice(0, MAX_UNMATCHED_WORD_CHECKS));
    /** The words past those, while no text read so far holds them. */
    const unchecked = new Set(tokens.slice(MAX_UNMATCHED_WORD_CHECKS));
    toc.entries.forEach((e, i) => {
      const row = texts[i];
      if (!row) return;
      const { text } = row;
      let missing: string | undefined;
      let needsSingular = false;
      let noSingleRemoval = false;
      for (const [token, word] of words) {
        if (text.includes(token)) {
          unmatched.delete(token);
          unchecked.delete(token);
        } else if (
          allowed.get(token)?.some((s) => occursAsWholeWord(retry ? text : row.description, s))
        ) {
          needsSingular = true;
        } else if (word === undefined || (missing !== undefined && missing !== word)) {
          noSingleRemoval = true;
          break;
        } else {
          missing = word;
        }
      }
      // Even when no removal rescues the row, the checked words this text may hold still count.
      if (noSingleRemoval) {
        for (const token of unmatched) if (text.includes(token)) unmatched.delete(token);
      }
      if (noSingleRemoval || missing === undefined) return;
      if (retry || !needsSingular) literal.add(missing);
      const codes = rescued.get(missing) ?? new Set<string>();
      rescued.set(missing, codes.add(e.code));
    });
    const wordRemovalCounts = [...new Set(words.values())].flatMap((word) => {
      if (word === undefined || !literal.has(word)) return [];
      const codes = rescued.get(word);
      return codes ? [{ word, totalMatches: codes.size }] : [];
    });
    const unmatchedWords = new Set(
      [...words].flatMap(([token, word]) =>
        word !== undefined && unmatched.has(token) ? [word] : [],
      ),
    );
    return {
      ...(wordRemovalCounts.length > 0 && { wordRemovalCounts }),
      ...(unmatchedWords.size > 0 && { unmatchedWords: [...unmatchedWords] }),
      ...(unmatched.size === words.size && { allWordsUnmatched: true as const }),
      ...(unchecked.size > 0 && { unmatchedWordsPartial: true as const }),
    };
  }

  /**
   * Single-pass bitmask evaluation for `countWithoutEachWord` when the dimension value
   * index ran (`words.size <= MAX_VALUE_SEARCH_WORDS`, so every distinct token fits in one
   * bit and all words sit within {@link MAX_UNMATCHED_WORD_CHECKS}). Reuses per-token
   * `labelsAtWordStart` marks from {@link searchValues} and caches value-label match bits
   * per metabase dataset across multi-placement TOC entries.
   */
  private countWithoutEachWordWithValues(
    toc: TocCache,
    texts: (SearchText | undefined)[],
    words: Map<string, string | undefined>,
    index: DimensionValueIndex,
    marksByToken: Map<string, Uint8Array | undefined>,
    allowed: ReadonlyMap<string, string[]>,
    literal: Set<string>,
    retry: boolean,
  ): BlockingWords {
    const tokens = [...words.keys()];
    const wordOfToken = tokens.map((token) => words.get(token));
    const flagSets = tokens.map((token) => {
      if (!marksByToken.has(token)) marksByToken.set(token, index.labelsAtWordStart(token));
      const typed = marksByToken.get(token);
      if (!retry) return typed;
      const flags = typed ? [typed] : [];
      for (const form of allowed.get(token) ?? []) {
        const marks = index.labelsAsWholeWord(form);
        if (marks) flags.push(marks);
      }
      return flags.length ? unionFlags(flags) : undefined;
    });
    const allMask = (1 << tokens.length) - 1;
    let hasAnyFlagMask = 0;
    for (let k = 0; k < flagSets.length; k++) {
      if (flagSets[k] !== undefined) hasAnyFlagMask |= 1 << k;
    }

    const singleWordOf = (mask: number): string | undefined => {
      let missing: string | undefined;
      for (let rest = mask; rest !== 0; rest &= rest - 1) {
        const word = wordOfToken[31 - Math.clz32(rest & -rest)];
        if (word === undefined || (missing !== undefined && missing !== word)) return undefined;
        missing = word;
      }
      return missing;
    };

    const catRescued = new Map<string, Set<string>>();
    const valRescued = new Map<string, Set<string>>();
    const addRescued = (target: Map<string, Set<string>>, word: string, code: string) => {
      const codes = target.get(word) ?? new Set<string>();
      target.set(word, codes.add(code));
    };

    const datasetCount = index.size.datasets;
    const valChecked = new Uint32Array(datasetCount);
    const valMatched = new Uint32Array(datasetCount);
    let unmatchedMask = allMask;

    toc.entries.forEach((e, i) => {
      const row = texts[i];
      if (!row) return;
      const { text } = row;
      let catMask = 0;
      let singularMask = 0;
      for (let k = 0; k < tokens.length; k++) {
        const token = tokens[k] as string;
        if (text.includes(token)) catMask |= 1 << k;
        else if (
          allowed.get(token)?.some((s) => occursAsWholeWord(retry ? text : row.description, s))
        )
          singularMask |= 1 << k;
      }
      if (retry) catMask |= singularMask;
      unmatchedMask &= ~catMask;

      const typed = singleWordOf(allMask & ~catMask);
      if (typed !== undefined) literal.add(typed);
      const catWord = singularMask ? singleWordOf(allMask & ~(catMask | singularMask)) : typed;
      if (catWord !== undefined) addRescued(catRescued, catWord, e.code);

      const dataset = index.datasetOf(e.code);
      if (dataset === undefined) return;

      const wantMask = hasAnyFlagMask & ~catMask;
      if (wantMask === 0) return;

      const impossibleMask = allMask & ~(catMask | hasAnyFlagMask);
      const canRescue = impossibleMask === 0 || singleWordOf(impossibleMask) !== undefined;
      const needMask = canRescue ? wantMask : wantMask & unmatchedMask;
      if (needMask === 0) return;

      const checked = valChecked[dataset] as number;
      const toCheck = needMask & ~checked;
      if (toCheck !== 0) {
        const found = index.matchedMask(dataset, flagSets, toCheck);
        valChecked[dataset] = checked | toCheck;
        valMatched[dataset] = (valMatched[dataset] as number) | found;
      }
      const valMask = valMatched[dataset] as number;
      unmatchedMask &= ~valMask;

      if (!canRescue) return;
      const valWord = singleWordOf(allMask & ~(catMask | valMask));
      if (valWord !== undefined) addRescued(valRescued, valWord, e.code);
    });

    const wordRemovalCounts = [...new Set(words.values())].flatMap((word) => {
      if (word === undefined) return [];
      const codes = literal.has(word) ? catRescued.get(word) : valRescued.get(word);
      return codes ? [{ word, totalMatches: codes.size }] : [];
    });
    const unmatchedWords = new Set(
      tokens.flatMap((_, k) => {
        const word = wordOfToken[k];
        return word !== undefined && (unmatchedMask & (1 << k)) !== 0 ? [word] : [];
      }),
    );
    return {
      valuesSearched: true,
      ...(wordRemovalCounts.length > 0 && { wordRemovalCounts }),
      ...(unmatchedWords.size > 0 && { unmatchedWords: [...unmatchedWords] }),
      ...(unmatchedMask === allMask && { allWordsUnmatched: true as const }),
    };
  }

  /**
   * The datasets a query that matched no catalogue text finds when a word may also occur
   * at a word start of the English label of a value the metabase lists for the dataset.
   * Every word must still be found, in the dataset's own text or in a value's label. Each
   * code keeps its placement whose text holds the most words, the first such in TOC order.
   *
   * Ordered by fewer words found only through values; then rows where one value's label
   * carries all of those words; then {@link searchTierOf} over the tokens the dataset's text
   * holds, in query order; then TOC order. `marks` holds, for each word found through
   * values, which labels carry it. `words` are the query's distinct tokens, at most
   * {@link MAX_VALUE_SEARCH_WORDS}; `marksByToken` caches `labelsAtWordStart` results for
   * reuse by {@link countWithoutEachWord} when this pass finds nothing.
   */
  private searchValues(
    index: DimensionValueIndex,
    toc: TocCache,
    texts: (SearchText | undefined)[],
    tokens: string[],
    words: string[],
    marksByToken: Map<string, Uint8Array | undefined>,
  ): Array<ValueRow & { marks: Uint8Array[] }> {
    let live: ValueRow[] = [];
    toc.entries.forEach((e, i) => {
      const dataset = texts[i] && index.datasetOf(e.code);
      if (dataset !== undefined) live.push({ dataset, i, through: 0 });
    });
    for (let k = 0; k < words.length && live.length > 0; k++) {
      const word = words[k] as string;
      const found = new Map<number, boolean>();
      live = live.filter((row) => {
        if (texts[row.i]?.text.includes(word)) return true;
        let has = found.get(row.dataset);
        if (has === undefined) {
          if (!marksByToken.has(word)) marksByToken.set(word, index.labelsAtWordStart(word));
          const marks = marksByToken.get(word);
          has = marks !== undefined && index.hasValue(row.dataset, marks);
          found.set(row.dataset, has);
        }
        if (has) row.through |= 1 << k;
        return has;
      });
    }

    const best = new Map<string, ValueRow>();
    for (const row of live) {
      const code = (toc.entries[row.i] as TocEntry).code;
      const kept = best.get(code);
      if (!kept || wordCount(row.through) < wordCount(kept.through)) best.set(code, row);
    }

    const wordIndex = new Map(words.map((word, k) => [word, k]));
    const tierOfThrough = new Map<number, ReturnType<typeof searchTierOf>>();
    return [...best.values()]
      .map((row) => {
        const marks = words.flatMap((word, k) =>
          row.through & (1 << k) ? [marksByToken.get(word) as Uint8Array] : [],
        );
        let tierOf = tierOfThrough.get(row.through);
        if (!tierOf) {
          tierOf = searchTierOf(
            tokens.filter((token) => (row.through & (1 << (wordIndex.get(token) as number))) === 0),
          );
          tierOfThrough.set(row.through, tierOf);
        }
        const e = toc.entries[row.i] as TocEntry;
        return {
          ...row,
          marks,
          sharesOne: marks.length === 1 || index.hasValueMarkedByAll(row.dataset, marks),
          tier: tierOf((texts[row.i] as SearchText).label, e.code),
        };
      })
      .sort(
        (a, b) =>
          a.marks.length - b.marks.length ||
          Number(b.sharesOne) - Number(a.sharesOne) ||
          a.tier - b.tier ||
          a.i - b.i,
      );
  }

  /**
   * Singular-retry counterpart to {@link searchValues}: runs only after typed catalogue,
   * typed value labels, and singular catalogue all return 0. Each eligible plural word may
   * also match its whole-word singular(s) in catalogue text or dimension value labels.
   * Reads (and may lazily populate) typed `labelsAtWordStart` entries in `typedMarksByToken`,
   * but keeps all singular `labelsAsWholeWord` marks strictly separate so a failed retry
   * never pollutes `countWithoutEachWord`.
   */
  private searchValuesSingular(
    index: DimensionValueIndex,
    toc: TocCache,
    texts: (SearchText | undefined)[],
    tokens: string[],
    words: string[],
    singularsByToken: ReadonlyMap<string, readonly string[]>,
    typedMarksByToken: Map<string, Uint8Array | undefined>,
  ): {
    matchedSingularQueries: string[];
    rows: Array<ValueRow & { marks: Uint8Array[] }>;
  } {
    const typedMarksOf = (word: string): Uint8Array | undefined => {
      if (!typedMarksByToken.has(word)) typedMarksByToken.set(word, index.labelsAtWordStart(word));
      return typedMarksByToken.get(word);
    };
    const singularMarksCache = new Map<string, Uint8Array | undefined>();
    const singularMarksOf = (singular: string): Uint8Array | undefined => {
      if (!singularMarksCache.has(singular)) {
        singularMarksCache.set(singular, index.labelsAsWholeWord(singular));
      }
      return singularMarksCache.get(singular);
    };

    let live: ValueRow[] = [];
    toc.entries.forEach((e, i) => {
      const dataset = texts[i] && index.datasetOf(e.code);
      if (dataset !== undefined) live.push({ dataset, i, through: 0 });
    });
    for (let k = 0; k < words.length && live.length > 0; k++) {
      const word = words[k] as string;
      const sings = singularsByToken.get(word);
      const found = new Map<number, boolean>();
      live = live.filter((row) => {
        const text = (texts[row.i] as SearchText).text;
        if (matchesTokenText(text, word, sings)) return true;
        let has = found.get(row.dataset);
        if (has === undefined) {
          const tMarks = typedMarksOf(word);
          has =
            (tMarks !== undefined && index.hasValue(row.dataset, tMarks)) ||
            (sings?.some((singular) => {
              const sMarks = singularMarksOf(singular);
              return sMarks !== undefined && index.hasValue(row.dataset, sMarks);
            }) ??
              false);
          found.set(row.dataset, has);
        }
        if (has) row.through |= 1 << k;
        return has;
      });
    }

    const best = new Map<string, ValueRow>();
    for (const row of live) {
      const code = (toc.entries[row.i] as TocEntry).code;
      const kept = best.get(code);
      if (!kept || wordCount(row.through) < wordCount(kept.through)) best.set(code, row);
    }

    if (best.size === 0) return { rows: [], matchedSingularQueries: [] };

    const usedSets = new Map<string, Set<string>>();
    const recordUsed = (word: string, singular: string) => {
      let set = usedSets.get(word);
      if (!set) {
        set = new Set<string>();
        usedSets.set(word, set);
      }
      set.add(singular);
    };

    const wordIndex = new Map(words.map((word, k) => [word, k]));
    const tierOfThrough = new Map<number, ReturnType<typeof searchTierOf>>();
    const rows = [...best.values()]
      .map((row) => {
        const text = (texts[row.i] as SearchText).text;
        const marks: Uint8Array[] = [];
        for (let k = 0; k < words.length; k++) {
          const word = words[k] as string;
          const sings = singularsByToken.get(word);
          if ((row.through & (1 << k)) === 0) {
            if (!text.includes(word) && sings) {
              const hit = sings.find((singular) => occursAsWholeWord(text, singular));
              if (hit) recordUsed(word, hit);
            }
            continue;
          }
          const tMarks = typedMarksOf(word);
          if (tMarks !== undefined && index.hasValue(row.dataset, tMarks)) {
            marks.push(tMarks);
            continue;
          }
          const matchedFlagSets: Uint8Array[] = [];
          for (const singular of sings ?? []) {
            const sMarks = singularMarksOf(singular);
            if (sMarks !== undefined && index.hasValue(row.dataset, sMarks)) {
              recordUsed(word, singular);
              matchedFlagSets.push(sMarks);
            }
          }
          marks.push(unionFlags(matchedFlagSets));
        }
        let tierOf = tierOfThrough.get(row.through);
        if (!tierOf) {
          tierOf = searchTierOf(
            tokens.filter((token) => (row.through & (1 << (wordIndex.get(token) as number))) === 0),
            singularsByToken,
          );
          tierOfThrough.set(row.through, tierOf);
        }
        const e = toc.entries[row.i] as TocEntry;
        return {
          ...row,
          marks,
          sharesOne: marks.length === 1 || index.hasValueMarkedByAll(row.dataset, marks),
          tier: tierOf((texts[row.i] as SearchText).label, e.code),
        };
      })
      .sort(
        (a, b) =>
          a.marks.length - b.marks.length ||
          Number(b.sharesOne) - Number(a.sharesOne) ||
          a.tier - b.tier ||
          a.i - b.i,
      );

    return {
      rows,
      matchedSingularQueries: matchedSingularQueriesOf(words, singularsByToken, usedSets),
    };
  }

  /**
   * Search datasets by keyword. The query is tokenized on whitespace and every
   * token must match (AND), folded via {@link foldForMatch} (ignoring case, accents, quotes/dashes, and letters like ł/ø), somewhere in a combined
   * `label + themePath + code` haystack — so concept-order and theme-named
   * queries resolve even when no single label contains the phrase verbatim.
   * Whitespace beside punctuation is removed from the haystack, never from a token,
   * so `Rev.2` finds `Rev. 2` while `R&D` and `DS-045409` keep their punctuation;
   * no query matches less than it would against the unfolded text.
   * A query with no token after folding matches nothing.
   *
   * Returns datasets only (not folders), one row per code: a dataset filed under
   * several TOC branches keeps its first literal matching placement as the canonical
   * `themePath`, so totals and page slots count unique query targets.
   *
   * Trim edge punctuation for matching unless the typed query already resolved
   * through value labels or singular retry. A literal catalogue hit admits additional
   * whole-word singulars from the reviewed vocabulary after the literal group.
   * Each group is ordered by {@link searchTierOf} over the tokens — label phrase, then
   * every word in label or code, then breadcrumb-only — and by that first matching
   * placement within a tier. A tier reads the label and code alone, so it is the same
   * whichever placement supplied the `themePath`.
   *
   * Results are paginated with an opaque cursor (`limit` = page size, capped at
   * 100) bound to the normalized query and the catalogue snapshot that produced
   * it. An unusable cursor — malformed, from another query, or from a catalogue
   * since refreshed — is rejected as `invalid_cursor` instead of silently paging
   * a different result set. A Comext merge that lands mid-walk keeps the snapshot,
   * so the cursor also carries the snapshot's length when the walk began: the
   * datasets the merge appended page after every match the walk began over, each
   * match still once.
   *
   * When no dataset's text holds every token, {@link searchValues} looks for the tokens
   * the text lacks in the English labels of the dataset's dimension values. Its rows
   * carry `matchedValues` and the result `matchedThroughValues`, and their cursor also
   * binds the value index snapshot (`valueIndex`), so an index refresh mid-walk rejects it
   * like a catalogue refresh. No search waits for the index: until one has loaded,
   * `valuesNotSearched` is `index_unavailable`; past {@link MAX_VALUE_SEARCH_WORDS}
   * distinct tokens it is `too_many_words`.
   *
   * Only when both typed catalogue and (when available) typed dimension value passes
   * return 0 matches, and at least one token has a singular from {@link singularsOf},
   * search retries once allowing each plural token to match its whole-word singular(s)
   * — catalogue text first, then dimension value labels. Those results return
   * `matchedSingularQueries` naming only the singular form(s) that actually matched and
   * bind `singular: true` on their cursor.
   *
   * An empty match reports the `DS-*` codes the query names that neither source lists
   * (`undisseminatedCodes`), so the caller can be told the collection is not
   * disseminated rather than to broaden the search, and — for two or more distinct
   * words — each word whose removal alone finds matches (`wordRemovalCounts`) and each
   * word no dataset matches (`unmatchedWords`, as first typed), with `allWordsUnmatched`
   * when that is every word, and `valuesSearched` when the dimension value pass ran and
   * participated in those checks. Without the value pass, `unmatchedWords` reads the first
   * {@link MAX_UNMATCHED_WORD_CHECKS} distinct words and `unmatchedWordsPartial` flags a
   * later word that may be one no dataset carries. `comextListMissing` flags that the
   * Comext list is not merged right now, so the `DS-*` collections were not searched and
   * absence from that list proves nothing; `catalogueLoadedAt` marks a catalogue a
   * failed refresh could not replace.
   */
  async search(
    query: string,
    limit: number,
    cursor: string | undefined,
    ctx: Context,
  ): Promise<SearchResult> {
    const { typed, tokens: cleaned } = searchWords(query);
    if (typed.length === 0) {
      if (cursor) throw invalidCursor();
      return { datasets: [], totalMatches: 0 };
    }
    const toc = await this.ensureLoaded(ctx);
    const marksByToken = new Map<string, Uint8Array | undefined>();

    /** Cursor identity: the normalized query plus the catalogue snapshot it was paged over. */
    const queryKey = typed.join(' ');
    const generation = toc.loadedAt.getTime();

    let offset = 0;
    let pageSize = limit;
    /** The snapshot's length when this walk began; any entry past it came from a Comext merge since. */
    let entryCount = toc.entries.length;
    /** Validate the result path once we know which pass answered the query. */
    const state = cursor
      ? this.decodeSearchCursor(cursor, queryKey, generation, entryCount, ctx)
      : undefined;
    if (state) {
      offset = state.offset;
      pageSize = Math.min(state.limit, MAX_PAGE_SIZE);
      entryCount = state.entryCount;
    }
    const sources = {
      ...(toc.comextRetryAt !== undefined && { comextListMissing: true }),
      ...this.staleness(toc),
    };
    const nextOffset = offset + pageSize;
    toc.searchText ??= this.buildSearchText(toc.entries);
    const texts = toc.searchText;
    passes: for (let tokens = typed; ; tokens = cleaned) {
      const normalized = tokens !== typed ? true : undefined;
      const probingTyped = tokens !== cleaned;
      const nextCursor = (
        total: number,
        options?: { singular?: true; valueIndex?: number; expanded?: true },
      ) => {
        if (
          state &&
          (state.normalized !== normalized ||
            state.expanded !== options?.expanded ||
            state.valueIndex !== options?.valueIndex ||
            state.singular !== Boolean(options?.singular))
        )
          throw invalidCursor();
        return (
          nextOffset < total && {
            nextCursor: encodeCursor({
              offset: nextOffset,
              limit: pageSize,
              query: queryKey,
              generation,
              entryCount,
              ...options,
              ...(normalized && { normalized }),
            }),
          }
        );
      };
      const distinct = [...new Set(tokens)];
      /** A literal catalogue hit is also a cleaned hit. Only probe the fallback
       * paths first if cleaning could displace them (e.g. "Spain, not allocated"). */
      const seen = new Set<string>();
      const literal: number[] = [];
      for (const [i, e] of toc.entries.entries()) {
        const row = texts[i];
        if (!row || seen.has(e.code) || !distinct.every((t) => row.text.includes(t))) continue;
        if (probingTyped) continue passes;
        seen.add(e.code);
        literal.push(i);
      }

      if (literal.length > 0) {
        const allowed = catalogueSingulars(distinct);
        const tierOf = searchTierOf(tokens, allowed, false);
        const pasted = normalized && foldSearchText(queryKey);
        const matched = literal.map((i) => {
          const e = toc.entries[i] as TocEntry;
          const { label } = texts[i] as SearchText;
          const exact = pasted && occursAtWordStart(label, pasted);
          return { e, i, appended: i >= entryCount, tier: exact ? -1 : tierOf(label, e.code) };
        });
        const singulars: string[] = [];
        if (allowed.size) {
          const { placements, used } = singularPlacements(
            toc.entries,
            texts,
            distinct,
            allowed,
            seen,
          );
          for (const word of distinct) {
            const hits = used.get(word);
            if (hits) singulars.push(...hits);
          }
          for (const i of placements) {
            const e = toc.entries[i] as TocEntry;
            const text = texts[i] as SearchText;
            matched.push({ e, i, appended: i >= entryCount, tier: tierOf(text.label, e.code) + 3 });
          }
        }
        matched.sort((a, b) => Number(a.appended) - Number(b.appended) || a.tier - b.tier);
        return {
          datasets: matched
            .slice(offset, nextOffset)
            .map(({ e, i }) => this.toDatasetResult(toc.entries, e, i)),
          totalMatches: matched.length,
          ...(singulars.length > 0 && {
            expansion: { count: matched.length - literal.length, singulars },
          }),
          ...sources,
          ...nextCursor(matched.length, allowed.size ? { expanded: true } : undefined),
        };
      }

      const index = this.valueIndex?.index;
      const valuesNotSearched: ValuesNotSearched | undefined =
        distinct.length > MAX_VALUE_SEARCH_WORDS
          ? 'too_many_words'
          : this.valueIndex && !index
            ? 'index_unavailable'
            : undefined;
      const valueSearch = index && !valuesNotSearched ? { index, marksByToken } : undefined;
      const valuePage = (
        index: DimensionValueIndex,
        rows: Array<ValueRow & { marks: Uint8Array[] }>,
        matchedSingularQueries?: string[],
      ) => ({
        datasets: rows.slice(offset, nextOffset).map(({ dataset, i, marks }) => {
          const { values, totalCount } = index.valuesMarked(dataset, marks);
          return {
            ...this.toDatasetResult(toc.entries, toc.entries[i] as TocEntry, i),
            matchedValues: values,
            matchedValueCount: totalCount,
          };
        }),
        totalMatches: rows.length,
        matchedThroughValues: true as const,
        ...(matchedSingularQueries && { matchedSingularQueries }),
        ...sources,
        ...nextCursor(rows.length, {
          valueIndex: index.loadedAt,
          ...(matchedSingularQueries && { singular: true as const }),
        }),
      });
      if (valueSearch) {
        const rows = this.searchValues(
          valueSearch.index,
          toc,
          texts,
          tokens,
          distinct,
          valueSearch.marksByToken,
        );
        if (rows.length > 0) return valuePage(valueSearch.index, rows);
      }

      const singularsByToken = new Map<string, string[]>();
      for (const token of distinct) {
        const candidates = singularsOf(token);
        if (candidates.length > 0) singularsByToken.set(token, candidates);
      }

      if (singularsByToken.size > 0) {
        const singularTierOf = searchTierOf(tokens, singularsByToken);
        const { placements, used } = singularPlacements(
          toc.entries,
          texts,
          distinct,
          singularsByToken,
        );
        const singularMatched = placements
          .map((i) => {
            const e = toc.entries[i] as TocEntry;
            const text = texts[i] as SearchText;
            return { e, i, appended: i >= entryCount, tier: singularTierOf(text.label, e.code) };
          })
          .sort((a, b) => Number(a.appended) - Number(b.appended) || a.tier - b.tier);

        if (singularMatched.length > 0) {
          return {
            datasets: singularMatched
              .slice(offset, nextOffset)
              .map(({ e, i }) => this.toDatasetResult(toc.entries, e, i)),
            totalMatches: singularMatched.length,
            matchedSingularQueries: matchedSingularQueriesOf(distinct, singularsByToken, used),
            ...sources,
            ...nextCursor(singularMatched.length, { singular: true }),
          };
        }

        if (valueSearch) {
          const { rows, matchedSingularQueries } = this.searchValuesSingular(
            valueSearch.index,
            toc,
            texts,
            tokens,
            distinct,
            singularsByToken,
            valueSearch.marksByToken,
          );
          if (rows.length > 0) {
            return valuePage(valueSearch.index, rows, matchedSingularQueries);
          }
        }
      }

      if (probingTyped) continue;
      if (cursor) throw invalidCursor();

      const undisseminatedCodes = tokens
        .filter((t) => DS_CODE_TOKEN.test(t) && !toc.codeIndex.has(t.toUpperCase()))
        .map((t) => t.toUpperCase());
      // Fold each typed word separately so an expansion or an empty fold cannot shift
      // the spelling used in recovery suggestions.
      const hints = this.removalHints(query, Boolean(normalized), toc, texts, marksByToken);
      return {
        datasets: [],
        totalMatches: 0,
        ...(undisseminatedCodes.length > 0 && { undisseminatedCodes }),
        ...hints,
        ...(valuesNotSearched && { valuesNotSearched }),
        ...sources,
      };
    }
  }
}

/** The one rejection for every unusable search cursor. */
function invalidCursor() {
  return invalidParams(
    'Unusable pagination cursor: it is malformed, was issued for a different query, or was issued against a catalogue snapshot that has since refreshed.',
    { reason: 'invalid_cursor' },
  );
}

/**
 * An SDMX timestamp (`2026-09-15T11:00:00+0200`) in the TOC's `dd.mm.yyyy` form, the
 * date read as published rather than shifted across time zones. Anything else is
 * returned unchanged rather than dropped.
 */
function toTocDate(timestamp: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(timestamp);
  return match ? `${match[3]}.${match[2]}.${match[1]}` : timestamp;
}

// --- Init/accessor pattern ---

let _service: EurostatCatalogueService | undefined;

export function initEurostatCatalogueService(config: AppConfig, storage: StorageService): void {
  _service = new EurostatCatalogueService(config, storage);
}

export function getEurostatCatalogueService(): EurostatCatalogueService {
  if (!_service) {
    throw new Error(
      'EurostatCatalogueService not initialized — call initEurostatCatalogueService() in setup()',
    );
  }
  return _service;
}
