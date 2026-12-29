/**
 * @fileoverview Eurostat Release Calendar Service — fetches, normalizes, filters, caches,
 * and paginates entries from Eurostat's public release calendar JSON endpoint.
 * @module services/eurostat-calendar/eurostat-calendar-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  invalidParams,
  McpError,
  requestCancelled,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  BoundedCache,
  decodeCursor,
  encodeCursor,
  fetchWithTimeout,
  isRecord,
  withExtra,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { foldSearchText } from '@/services/eurostat-catalogue/search-text.js';
import {
  fetchHttpStatus,
  isTransientHttpStatus,
  upstreamFault,
} from '@/services/eurostat-outage.js';
import { foldForMatch } from '@/services/fold-for-match.js';
import type { CalendarRelease, ListReleasesInput, ListReleasesResult } from './types.js';

/** Relative path of Eurostat's public release calendar JSON endpoint on `ec.europa.eu`. */
const CALENDAR_ENDPOINT_PATH = '/eurostat/o/calendars/eventsJson';

/** Default forward lookahead window when `to_date` is omitted. */
const DEFAULT_WINDOW_DAYS = 90;

/** Upper bound on entries returned per page, matching the tool's `limit` cap. */
const MAX_PAGE_SIZE = 100;

/** Normalized windows are reused for 1 hour to stay within Eurostat's per-node quota. */
const CALENDAR_CACHE_TTL_MS = 60 * 60 * 1000;

/** Byte budget for cached calendar windows (~8 MiB holds dozens of 90-day windows). */
const CALENDAR_CACHE_MAX_BYTES = 8 * 1024 * 1024;

/** Type label marking a statistical data release (covers all Euro indicators releases too). */
const DATA_RELEASE_LABEL = 'Data release';

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Every published calendar dataset code holds at least one digit or underscore (search matching). */
const DATASET_CODE_TOKEN = /[0-9_]/;

/**
 * Dataset-code token shapes for the zero-match reminder in `eurostat_list_releases`,
 * verified against Eurostat's live TOC (7,752 codes) and Comext dataflow list (11 codes):
 * - underscore codes/prefixes (`nama_10_gdp`, `prc_hicp`, `env_air_no2`),
 * - Comext `DS-*` codes/prefixes (`ds-045409`, `ds-05`),
 * - non-underscore predefined table codes, all `t`-prefixed (`tai02`, `teibs010`,
 *   `tps00001`, `tgs00010`, `tipsbp100`, `tqoe1c2`).
 * Excludes years (`2028`), quarters (`q4`), chemical/geo abbreviations (`co2`, `eu27`),
 * `nuts2`/`nuts3`, `covid-19`, and plain numbers.
 */
const DATASET_CODE_REMINDER_TOKEN =
  /^(?:[a-z0-9]+_[a-z0-9_-]*|ds-\d+|t[a-z]{2,}(?:\d{2,}|\d+[a-z]+\d+))$/;

const LUXEMBOURG_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Luxembourg',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Internal cached entry pairing the clean output record with its sort and filter keys. */
interface CachedReleaseEntry {
  foldedDatasetCodes: readonly string[];
  foldedTitle: string;
  isDataRelease: boolean;
  recordId: string;
  release: CalendarRelease;
}

/**
 * Whether any folded whitespace token of `query` looks like a Eurostat dataset code
 * (used to decide whether a zero-match notice adds the dataset-code omission reminder).
 */
export function hasDatasetCodeToken(query: string): boolean {
  return foldForMatch(query)
    .split(/\s+/)
    .some((token) => DATASET_CODE_REMINDER_TOKEN.test(token));
}

/** Today's calendar date (`YYYY-MM-DD`) in Eurostat's `Europe/Luxembourg` time zone. */
export function todayInLuxembourg(now: Date = new Date()): string {
  const parts = LUXEMBOURG_DATE.formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  return `${year}-${month}-${day}`;
}

/** Adds `days` calendar days to a `YYYY-MM-DD` string using UTC calendar arithmetic (DST-safe). */
export function addCalendarDays(isoDate: string, days: number): string {
  const parsed = parseIsoDate(isoDate);
  if (!parsed) {
    throw validationError(`Invalid ISO date "${isoDate}".`, { reason: 'invalid_date_range' });
  }
  const shifted = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + days));
  const year = String(shifted.getUTCFullYear()).padStart(4, '0');
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Parses a strict `YYYY-MM-DD` calendar date, rejecting impossible dates like `2026-02-29`. */
function parseIsoDate(dateStr: string): { day: number; month: number; year: number } | undefined {
  const match = ISO_DATE_RE.exec(dateStr);
  if (!match) return;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return;
  }
  return { year, month, day };
}

/** Extracts and validates the `YYYY-MM-DD` date prefix from a raw calendar `start` timestamp. */
function extractStartDate(start: unknown): string | undefined {
  if (typeof start !== 'string' || start.length < 10) return;
  const datePart = start.slice(0, 10);
  return parseIsoDate(datePart) ? datePart : undefined;
}

/** Plain UTF-16 code-unit order so tie-breaks never drift across locales or runtimes. */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Normalizes raw `{ label, order }[]` entries into unique labels sorted ascending by `order`. */
function normalizeTypes(rawTypes: unknown): string[] {
  if (!Array.isArray(rawTypes)) return [];
  const tagged: Array<{ label: string; order: number }> = [];
  for (const item of rawTypes) {
    if (!isRecord(item)) continue;
    const rawLabel = item.label;
    if (typeof rawLabel !== 'string') continue;
    const label = rawLabel.trim();
    if (!label) continue;
    const rawOrder = item.order;
    const order =
      typeof rawOrder === 'number' && Number.isFinite(rawOrder)
        ? rawOrder
        : Number.POSITIVE_INFINITY;
    tagged.push({ label, order });
  }
  tagged.sort((a, b) => a.order - b.order || compareCodeUnits(a.label, b.label));
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const { label } of tagged) {
    if (seen.has(label)) continue;
    seen.add(label);
    labels.push(label);
  }
  return labels;
}

/** Splits comma-separated `datasetCodes`, dropping blanks and literal `"undefined"` case-insensitively. */
function normalizeDatasetCodes(rawCodes: unknown): string[] | undefined {
  if (typeof rawCodes !== 'string' || !rawCodes.trim()) return;
  const seen = new Set<string>();
  const codes: string[] = [];
  for (const part of rawCodes.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const folded = trimmed.toLowerCase();
    if (folded === 'undefined' || seen.has(folded)) continue;
    seen.add(folded);
    codes.push(trimmed);
  }
  return codes.length > 0 ? codes : undefined;
}

/** Formats a wait duration in whole seconds into human-readable units. */
function describeWait(seconds: number): string {
  if (seconds <= 120) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  if (seconds <= 7_200) {
    const minutes = Math.ceil(seconds / 60);
    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  }
  const hours = Math.ceil(seconds / 3_600);
  return `${hours} hour${hours === 1 ? '' : 's'}`;
}

/** Tailored recovery hint for rate-limit, Retry-After, or non-retryable calendar responses. */
function calendarFaultRecovery(
  status: number | undefined,
  retryAfter: number | undefined,
): { hint: string } | undefined {
  if (status === 429) {
    if (retryAfter !== undefined) {
      return {
        hint:
          retryAfter > 0
            ? `Eurostat's release calendar rate-limited this request. Wait ${describeWait(retryAfter)} before retrying.`
            : "Eurostat's release calendar rate-limited this request. Wait a moment before retrying.",
      };
    }
    return {
      hint: "Eurostat's release calendar rate-limited this request. Wait a few minutes before retrying.",
    };
  }
  if (status === 503 && retryAfter !== undefined && retryAfter > 0) {
    return {
      hint: `Eurostat's release calendar answered HTTP 503. Wait ${describeWait(retryAfter)} before retrying.`,
    };
  }
  if (status !== undefined && !isTransientHttpStatus(status)) {
    return {
      hint: `Eurostat's release calendar refused the request with HTTP ${status}. Check from_date and to_date or try a narrower window; repeating the identical request is unlikely to help.`,
    };
  }
  return;
}

/** Builds the calendar endpoint URL derived from `EUROSTAT_BASE_URL`'s origin. */
function buildCalendarUrl(baseUrl: string, fromDate: string, toDate: string): URL {
  const url = new URL(CALENDAR_ENDPOINT_PATH, baseUrl);
  url.searchParams.set('theme', '0');
  url.searchParams.set('category', '0');
  url.searchParams.set('start', `${fromDate}T00:00:00Z`);
  url.searchParams.set('end', `${toDate}T23:59:59Z`);
  return url;
}

/**
 * Parses, strictly window-filters, normalizes, and deterministically sorts a raw JSON payload
 * from Eurostat's `eventsJson` endpoint. Non-JSON, non-array, or wholly malformed non-empty
 * responses throw a non-retryable `upstream_fault`.
 */
export function parseCalendarPayload(
  text: string,
  fromDate: string,
  toDate: string,
): CachedReleaseEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw serviceUnavailable(
      `Eurostat's release calendar returned an unreadable response for ${fromDate}..${toDate}.`,
      {
        reason: 'upstream_fault',
        fromDate,
        toDate,
        retryable: false,
        recovery: {
          hint: "Eurostat's release calendar returned an unexpected non-JSON response (such as an error or maintenance page). Try again later once the service recovers.",
        },
      },
      { cause: error },
    );
  }
  if (!Array.isArray(parsed)) {
    throw serviceUnavailable(
      `Eurostat's release calendar returned an unexpected payload shape for ${fromDate}..${toDate} (expected JSON array).`,
      {
        reason: 'upstream_fault',
        fromDate,
        toDate,
        retryable: false,
        recovery: {
          hint: "Eurostat's release calendar returned an unexpected payload shape. Try again later once the service recovers.",
        },
      },
    );
  }

  let validEntryCount = 0;
  const entries: CachedReleaseEntry[] = [];
  for (const raw of parsed) {
    if (!isRecord(raw)) continue;
    const date = extractStartDate(raw.start);
    if (!date) continue;
    if (typeof raw.title !== 'string' || raw.title.trim() === '') continue;
    validEntryCount += 1;

    // Eurostat pads past `end` (up to ~7 days); filter strictly before counting, sorting, and paging.
    if (date < fromDate || date > toDate) continue;

    const title = raw.title;
    const period = typeof raw.period === 'string' ? raw.period.trim() : '';
    const theme = typeof raw.theme === 'string' ? raw.theme.trim() : '';
    const types = normalizeTypes(raw.types);
    const datasetCodes = normalizeDatasetCodes(raw.datasetCodes);
    const recordId =
      typeof raw.recordid === 'string'
        ? raw.recordid
        : typeof raw.recordid === 'number'
          ? String(raw.recordid)
          : '';

    const release: CalendarRelease = {
      date,
      title,
      ...(period && { referencePeriod: period }),
      ...(theme && { theme }),
      types,
      euroIndicator: raw.euroind === true,
      ...(datasetCodes && { datasetCodes }),
    };

    entries.push({
      release,
      recordId,
      foldedTitle: foldSearchText(title),
      foldedDatasetCodes: datasetCodes ? datasetCodes.map(foldForMatch) : [],
      isDataRelease: types.includes(DATA_RELEASE_LABEL),
    });
  }

  if (parsed.length > 0 && validEntryCount === 0) {
    throw serviceUnavailable(
      `Eurostat's release calendar returned no recognizable calendar entries for ${fromDate}..${toDate}.`,
      {
        reason: 'upstream_fault',
        fromDate,
        toDate,
        retryable: false,
        recovery: {
          hint: "Eurostat's release calendar returned an unexpected payload structure. Try again later once the service recovers.",
        },
      },
    );
  }

  entries.sort(
    (a, b) =>
      compareCodeUnits(a.release.date, b.release.date) ||
      compareCodeUnits(a.release.title, b.release.title) ||
      compareCodeUnits(a.release.referencePeriod ?? '', b.release.referencePeriod ?? '') ||
      compareCodeUnits(a.recordId, b.recordId),
  );

  return entries;
}

export class EurostatCalendarService {
  /**
   * Normalized, sorted calendar windows keyed by `${origin}|${fromDate}..${toDate}`.
   * Reused for 1 hour with shared in-flight deduplication and per-caller abort isolation.
   */
  private readonly cache = new BoundedCache<readonly CachedReleaseEntry[]>({
    name: 'eurostat-calendar',
    ttlMs: CALENDAR_CACHE_TTL_MS,
    maxBytes: CALENDAR_CACHE_MAX_BYTES,
  });

  // config and storage accepted to match the standard service init pattern;
  // this service uses only the Eurostat public API and per-request config.
  // biome-ignore lint/complexity/noUselessConstructor: standard init pattern
  constructor(_config: AppConfig, _storage: StorageService) {}

  /** Fetches, filters, and paginates releases for the requested window and filters. */
  async listReleases(options: ListReleasesInput, ctx: Context): Promise<ListReleasesResult> {
    const defaultedFrom = !options.fromDate;
    const fromDate = options.fromDate ?? todayInLuxembourg();
    const toDate = options.toDate ?? addCalendarDays(fromDate, DEFAULT_WINDOW_DAYS);

    if (fromDate > toDate) {
      const hint = defaultedFrom
        ? `from_date defaulted to today in Europe/Luxembourg (${fromDate}), which is after to_date (${toDate}). Pass an explicit from_date on or before ${toDate}, or omit to_date to look ${DEFAULT_WINDOW_DAYS} days ahead.`
        : `Pass from_date on or before to_date (got ${fromDate} to ${toDate}).`;
      throw validationError(
        defaultedFrom
          ? `Invalid date range: to_date (${toDate}) is before the defaulted from_date (${fromDate}, today in Europe/Luxembourg).`
          : `Invalid date range: from_date (${fromDate}) is after to_date (${toDate}).`,
        {
          reason: 'invalid_date_range',
          fromDate,
          toDate,
          recovery: { hint },
        },
      );
    }

    const trimmedQuery = options.query?.trim() || undefined;
    const tokens = trimmedQuery ? foldForMatch(trimmedQuery).split(/\s+/).filter(Boolean) : [];
    const foldedQuery = tokens.join(' ');
    const cursor = options.cursor?.trim() || undefined;

    let offset = 0;
    let pageSize = Math.min(options.limit, MAX_PAGE_SIZE);
    if (cursor) {
      const decoded = this.decodeCalendarCursor(
        cursor,
        { fromDate, toDate, includeArticles: options.includeArticles, query: foldedQuery },
        ctx,
      );
      offset = decoded.offset;
      pageSize = decoded.limit;
    }

    const url = buildCalendarUrl(getServerConfig().baseUrl, fromDate, toDate);
    const cacheKey = `${url.origin}|${fromDate}..${toDate}`;
    const entries = await this.loadWindow(cacheKey, url, fromDate, toDate, ctx);

    const matchesEntry = (entry: CachedReleaseEntry, token: string): boolean =>
      entry.foldedTitle.includes(token) ||
      (DATASET_CODE_TOKEN.test(token) &&
        entry.foldedDatasetCodes.some((code) => code.startsWith(token)));

    const queryMatches =
      trimmedQuery === undefined
        ? entries
        : tokens.length === 0
          ? []
          : entries.filter((entry) => tokens.every((token) => matchesEntry(entry, token)));

    const matched = options.includeArticles
      ? queryMatches
      : queryMatches.filter((entry) => entry.isDataRelease);
    const hiddenArticleMatches = options.includeArticles ? 0 : queryMatches.length - matched.length;

    const releases = matched.slice(offset, offset + pageSize).map((entry) => entry.release);
    const nextOffset = offset + pageSize;
    const nextCursor =
      nextOffset < matched.length
        ? encodeCursor({
            offset: nextOffset,
            limit: pageSize,
            fromDate,
            toDate,
            includeArticles: options.includeArticles,
            query: foldedQuery,
          })
        : undefined;

    return {
      releases,
      fromDate,
      toDate,
      totalMatches: matched.length,
      hiddenArticleMatches,
      ...(nextCursor !== undefined && { nextCursor }),
      ...(trimmedQuery !== undefined && { query: trimmedQuery }),
    };
  }

  private decodeCalendarCursor(
    cursor: string,
    expected: {
      fromDate: string;
      includeArticles: boolean;
      query: string;
      toDate: string;
    },
    ctx: Context,
  ): { limit: number; offset: number } {
    try {
      const state = decodeCursor(cursor, ctx);
      if (
        state.fromDate === expected.fromDate &&
        state.toDate === expected.toDate &&
        state.includeArticles === expected.includeArticles &&
        state.query === expected.query
      ) {
        return { offset: state.offset, limit: Math.min(state.limit, MAX_PAGE_SIZE) };
      }
    } catch {
      // Undecodable cursor — same rejection as one that decodes for different parameters.
    }
    throw invalidParams(
      'Unusable pagination cursor: it is malformed or was issued for a different date window, article filter, or query.',
      { reason: 'invalid_cursor' },
    );
  }

  private async loadWindow(
    cacheKey: string,
    url: URL,
    fromDate: string,
    toDate: string,
    ctx: Context,
  ): Promise<readonly CachedReleaseEntry[]> {
    try {
      return await this.cache.getOrLoad(
        cacheKey,
        (loadSignal) => this.fetchWindow(url, fromDate, toDate, loadSignal, ctx),
        { signal: ctx.signal },
      );
    } catch (error) {
      if (ctx.signal.aborted) {
        throw requestCancelled(
          'The request was cancelled while waiting on the Eurostat release calendar.',
          undefined,
          { cause: error },
        );
      }
      throw error;
    }
  }

  private fetchWindow(
    url: URL,
    fromDate: string,
    toDate: string,
    loadSignal: AbortSignal,
    ctx: Context,
  ): Promise<readonly CachedReleaseEntry[]> {
    const timeoutMs = getServerConfig().requestTimeoutMs;
    const fetchCtx = withExtra(ctx, { endpoint: 'release-calendar', fromDate, toDate });

    return withRetry(
      async (attempt) => {
        const response = await fetchWithTimeout(
          url.toString(),
          Math.min(timeoutMs, Math.max(1, attempt.remainingMs)),
          fetchCtx,
          { signal: attempt.signal },
        );
        const text = await response.text();
        return parseCalendarPayload(text, fromDate, toDate);
      },
      {
        operation: 'fetchReleaseCalendar',
        context: fetchCtx,
        baseDelayMs: 1000,
        deadlineMs: timeoutMs,
        signal: loadSignal,
      },
    ).catch((error: unknown) => {
      if (loadSignal.aborted) throw error;
      if (error instanceof McpError && error.data?.reason === 'upstream_fault') throw error;
      if (error instanceof McpError && error.data?.reason === 'retry_deadline_exceeded') {
        const { deadlineMs, elapsedMs, retryAttempts } = error.data as {
          deadlineMs: number;
          elapsedMs: number;
          retryAttempts: number;
        };
        throw timeout(
          `Eurostat's release calendar did not respond for ${fromDate}..${toDate} within its ${deadlineMs.toLocaleString('en-US')} ms deadline (${retryAttempts} attempt${retryAttempts === 1 ? '' : 's'}).`,
          {
            reason: 'retry_deadline_exceeded',
            fromDate,
            toDate,
            deadlineMs,
            elapsedMs,
            retryAttempts,
            retryable: true,
            recovery: {
              hint: "Eurostat's release calendar did not respond within the request deadline. Retry in a few minutes, or try a narrower from_date/to_date window.",
            },
          },
          { cause: error },
        );
      }
      const status = fetchHttpStatus(error);
      const rawRetryAfter = error instanceof McpError ? error.data?.retryAfter : undefined;
      const retryAfter =
        typeof rawRetryAfter === 'number' && Number.isFinite(rawRetryAfter) && rawRetryAfter >= 0
          ? rawRetryAfter
          : undefined;
      const recovery = calendarFaultRecovery(status, retryAfter);
      throw (
        upstreamFault(error, "Eurostat's release calendar", `the ${fromDate}..${toDate} window`, {
          fromDate,
          toDate,
          ...(recovery && { recovery }),
        }) ?? error
      );
    });
  }
}

// --- Init/accessor pattern ---

let _service: EurostatCalendarService | undefined;

export function initEurostatCalendarService(config: AppConfig, storage: StorageService): void {
  _service = new EurostatCalendarService(config, storage);
}

export function getEurostatCalendarService(): EurostatCalendarService {
  if (!_service) {
    throw new Error(
      'EurostatCalendarService not initialized — call initEurostatCalendarService() in setup()',
    );
  }
  return _service;
}
