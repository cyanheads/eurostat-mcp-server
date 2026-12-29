/**
 * @fileoverview Eurostat Methodology Service — resolves datasets to ESMS/SIMS/ESMS-IP2/ESQRS
 * metadata documents, validates document identifiers, caches parsed pages in a BoundedCache,
 * and returns either an outline or requested section subtrees.
 * @module services/eurostat-methodology/eurostat-methodology-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  McpError,
  notFound,
  requestCancelled,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { BoundedCache, fetchWithTimeout, withExtra, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { getEurostatDataService } from '@/services/eurostat-data/eurostat-data-service.js';
import {
  fetchHttpStatus,
  isTransientHttpStatus,
  upstreamFault,
} from '@/services/eurostat-outage.js';
import { extractMetadataSlugFromUrl, parseEsmsHtml } from './esms-parser.js';
import type { GetMethodologyInput, MethodologyResult, ParsedMethodologyDocument } from './types.js';

/** Valid bare Eurostat metadata document slug after lowercasing. */
const BARE_SLUG_RE = /^[a-z0-9_-]+$/;

/** Cache TTL matching Eurostat's metadata cache (1 hour). */
const METHODOLOGY_CACHE_TTL_MS = 60 * 60 * 1000;

/** Byte budget for parsed methodology pages (~16 MiB holds >100 parsed pages). */
const METHODOLOGY_CACHE_MAX_BYTES = 16 * 1024 * 1024;

/** Canonical path prefix for English Eurostat metadata HTML pages. */
const METADATA_PATH_PREFIX = '/eurostat/cache/metadata/en/';

/** Allowed hosts for Eurostat metadata URLs: `ec.europa.eu` plus the configured base URL host. */
function allowedMetadataHosts(baseUrl: string): ReadonlySet<string> {
  const hosts = new Set<string>(['ec.europa.eu']);
  try {
    hosts.add(new URL(baseUrl).hostname.toLowerCase());
  } catch {
    // baseUrl is validated by server-config; keep ec.europa.eu if somehow unparseable.
  }
  return hosts;
}

/**
 * Validate a caller-supplied `document` identifier (bare slug with optional `.htm`
 * or full Eurostat metadata URL) before any network call.
 *
 * Returns the normalized lowercase document slug, or throws `invalid_document`.
 */
export function parseDocumentIdentifier(rawDocument: string, baseUrl: string): string {
  const trimmed = rawDocument.trim();
  if (!trimmed || /[\r\n\t\0]/.test(trimmed)) {
    throw validationError(
      'Metadata document identifier cannot be empty. Pass a Eurostat document code (e.g., "employ_esms") or a Eurostat metadata URL.',
      { reason: 'invalid_document', document: rawDocument },
    );
  }

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    const slug = extractMetadataSlugFromUrl(trimmed, allowedMetadataHosts(baseUrl));
    if (!slug) {
      throw validationError(
        `Invalid Eurostat metadata URL "${trimmed}". Expected a Eurostat metadata page URL with no query string or path traversal, or a bare document code like "employ_esms".`,
        { reason: 'invalid_document', document: rawDocument },
      );
    }
    return slug;
  }

  // Bare code (optional `.htm` suffix): reject URL schemes, slashes, traversal, queries, fragments.
  if (
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes(':') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('..') ||
    trimmed.includes('%')
  ) {
    throw validationError(
      `Invalid metadata document identifier "${trimmed}". Pass a bare Eurostat document code (e.g., "employ_esms") or a full Eurostat metadata URL.`,
      { reason: 'invalid_document', document: rawDocument },
    );
  }

  const withoutExt = lower.endsWith('.htm') ? lower.slice(0, -4) : lower;
  if (!BARE_SLUG_RE.test(withoutExt)) {
    throw validationError(
      `Invalid metadata document code "${trimmed}". Document codes contain only letters, digits, underscores, and hyphens (e.g., "employ_esms").`,
      { reason: 'invalid_document', document: rawDocument },
    );
  }

  return withoutExt;
}

/** Estimate retained heap bytes for one parsed methodology document. */
export function estimateParsedMethodologyBytes(doc: ParsedMethodologyDocument): number {
  let bytes =
    512 +
    2 *
      (doc.document.length +
        doc.title.length +
        doc.url.length +
        (doc.compilingAgency?.length ?? 0) +
        (doc.lastUpdated?.length ?? 0));
  for (const entry of doc.outline) {
    bytes += 96 + 2 * (entry.id.length + entry.number.length + entry.title.length);
  }
  for (const rel of doc.relatedDocuments) {
    bytes += 80 + 2 * (rel.document.length + rel.title.length);
  }
  for (const annex of doc.annexes) {
    bytes += 80 + 2 * (annex.title.length + annex.url.length);
  }
  for (const sec of doc.sections) {
    bytes += 112 + 2 * (sec.id.length + sec.number.length + sec.title.length + sec.content.length);
  }
  for (const [id, indices] of doc.sectionSubtrees) {
    bytes += 64 + 2 * id.length + 8 * indices.length;
  }
  return bytes;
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

/** Tailored recovery hint for rate-limit, Retry-After, or non-retryable metadata responses. */
function methodologyFaultRecovery(
  status: number | undefined,
  retryAfter: number | undefined,
): { hint: string } | undefined {
  if (status === 429) {
    if (retryAfter !== undefined) {
      return {
        hint:
          retryAfter > 0
            ? `Eurostat's metadata host rate-limited this request. Wait ${describeWait(retryAfter)} before retrying.`
            : "Eurostat's metadata host rate-limited this request. Wait a moment before retrying.",
      };
    }
    return {
      hint: "Eurostat's metadata host rate-limited this request. Wait a few minutes before retrying.",
    };
  }
  if (status === 503 && retryAfter !== undefined && retryAfter > 0) {
    return {
      hint: `Eurostat's metadata host is temporarily unavailable. Wait ${describeWait(retryAfter)} before retrying.`,
    };
  }
  if (status !== undefined && !isTransientHttpStatus(status)) {
    return {
      hint: "Eurostat's metadata host refused the request. Verify the dataset code or document identifier; repeating the identical request is unlikely to help.",
    };
  }
  return undefined;
}

/** Trim, strip optional leading `#`, and deduplicate requested section IDs case-insensitively. */
function normalizeRequestedSections(rawSections: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of rawSections) {
    const trimmed = raw.trim();
    const cleaned = trimmed.startsWith('#') ? trimmed.slice(1).trim() : trimmed;
    const token = cleaned || trimmed || raw;
    const folded = token.toLowerCase();
    if (seen.has(folded)) continue;
    seen.add(folded);
    normalized.push(token);
  }
  return normalized;
}

export class EurostatMethodologyService {
  /**
   * Parsed methodology documents keyed by `${origin}|${document}`.
   * Reused for 1 hour with shared in-flight deduplication and per-caller abort isolation.
   */
  private readonly cache = new BoundedCache<ParsedMethodologyDocument>({
    name: 'eurostat-methodology',
    ttlMs: METHODOLOGY_CACHE_TTL_MS,
    maxBytes: METHODOLOGY_CACHE_MAX_BYTES,
    sizeOf: estimateParsedMethodologyBytes,
  });

  // config and storage accepted to match the standard service init pattern;
  // this service uses only the Eurostat public API and per-request config.
  // biome-ignore lint/complexity/noUselessConstructor: standard init pattern
  constructor(_config: AppConfig, _storage: StorageService) {}

  /** Resolve a dataset code or document identifier, fetch/cache the page, and return outline or sections. */
  async getMethodology(input: GetMethodologyInput, ctx: Context): Promise<MethodologyResult> {
    const datasetCode = input.datasetCode?.trim() || undefined;
    const rawDocument = input.document?.trim() || undefined;

    if (rawDocument !== undefined && datasetCode !== undefined) {
      throw validationError('Pass either dataset_code or document, not both.', {
        reason: 'conflicting_params',
      });
    }

    let documentSlug: string;
    let baseUrl: string;
    if (rawDocument !== undefined) {
      baseUrl = getServerConfig().baseUrl;
      documentSlug = parseDocumentIdentifier(rawDocument, baseUrl);
    } else if (datasetCode !== undefined) {
      baseUrl = getServerConfig().baseUrl;
      const metadataUrl = await getEurostatDataService().getDatasetMetadataUrl(datasetCode, ctx);
      if (!metadataUrl) {
        throw notFound(
          `Dataset "${datasetCode}" publishes no Eurostat methodology metadata page.`,
          {
            reason: 'no_metadata',
            datasetCode,
            recovery: {
              hint: `Dataset "${datasetCode}" has no linked methodology page on Eurostat. Use eurostat_get_dataset_info for its description and explanatory notes, or pass a related document code directly.`,
            },
          },
        );
      }
      const slug = extractMetadataSlugFromUrl(metadataUrl, allowedMetadataHosts(baseUrl));
      if (!slug) {
        throw serviceUnavailable(
          `Eurostat published an unrecognized methodology link for dataset "${datasetCode}".`,
          { reason: 'upstream_fault', datasetCode, retryable: false },
        );
      }
      documentSlug = slug;
    } else {
      throw validationError(
        'Pass either dataset_code or document to identify the methodology page.',
        { reason: 'conflicting_params' },
      );
    }

    const parsed = await this.loadDocument(documentSlug, baseUrl, ctx);

    const requestedRaw = input.sections;
    if (!requestedRaw || requestedRaw.length === 0) {
      return {
        document: parsed.document,
        ...(datasetCode && { datasetCode }),
        title: parsed.title,
        ...(parsed.compilingAgency && { compilingAgency: parsed.compilingAgency }),
        url: parsed.url,
        ...(parsed.lastUpdated && { lastUpdated: parsed.lastUpdated }),
        outline: parsed.outline.map((entry) => ({ ...entry })),
        ...(parsed.relatedDocuments.length > 0 && {
          relatedDocuments: parsed.relatedDocuments.map((rel) => ({ ...rel })),
        }),
        ...(parsed.annexes.length > 0 && {
          annexes: parsed.annexes.map((annex) => ({ ...annex })),
        }),
      };
    }

    const requested = normalizeRequestedSections(requestedRaw);
    const matchedIndices = new Set<number>();
    const unknownSections: string[] = [];

    for (const id of requested) {
      const indices = parsed.sectionSubtrees.get(id.toLowerCase());
      if (!indices || indices.length === 0) {
        unknownSections.push(id);
      } else {
        for (const idx of indices) matchedIndices.add(idx);
      }
    }

    const validSections = parsed.outline.map((entry) => entry.id);

    if (matchedIndices.size === 0) {
      const validList = validSections.join(', ');
      throw notFound(
        `No requested section matched in "${parsed.document}": ${unknownSections.join(', ')}.`,
        {
          reason: 'section_not_found',
          document: parsed.document,
          unknownSections,
          validSections,
          recovery: {
            hint: `Use one of the available section IDs in "${parsed.document}": ${validList}.`,
          },
        },
        { literals: unknownSections },
      );
    }

    const orderedSections = [...matchedIndices]
      .sort((a, b) => a - b)
      .flatMap((idx) => {
        const sec = parsed.sections[idx];
        return sec ? [{ ...sec }] : [];
      });

    return {
      document: parsed.document,
      ...(datasetCode && { datasetCode }),
      title: parsed.title,
      ...(parsed.compilingAgency && { compilingAgency: parsed.compilingAgency }),
      url: parsed.url,
      ...(parsed.lastUpdated && { lastUpdated: parsed.lastUpdated }),
      sections: orderedSections,
      ...(unknownSections.length > 0 && { unknownSections, validSections }),
    };
  }

  private async loadDocument(
    document: string,
    baseUrl: string,
    ctx: Context,
  ): Promise<ParsedMethodologyDocument> {
    const origin = new URL(baseUrl).origin;
    const url = `${origin}${METADATA_PATH_PREFIX}${document}.htm`;
    const cacheKey = `${origin}|${document}`;
    const allowedHosts = allowedMetadataHosts(baseUrl);

    try {
      return await this.cache.getOrLoad(
        cacheKey,
        (loadSignal) => this.fetchDocument(document, url, allowedHosts, loadSignal, ctx),
        { signal: ctx.signal },
      );
    } catch (error) {
      if (ctx.signal.aborted) {
        throw requestCancelled(
          `The request was cancelled while waiting on Eurostat methodology document "${document}".`,
          undefined,
          { cause: error },
        );
      }
      throw error;
    }
  }

  private fetchDocument(
    document: string,
    url: string,
    allowedHosts: ReadonlySet<string>,
    loadSignal: AbortSignal,
    ctx: Context,
  ): Promise<ParsedMethodologyDocument> {
    const timeoutMs = getServerConfig().requestTimeoutMs;
    const fetchCtx = withExtra(ctx, { endpoint: 'esms-methodology', document });

    return withRetry(
      async (attempt) => {
        let response: Awaited<ReturnType<typeof fetchWithTimeout>>;
        try {
          response = await fetchWithTimeout(
            url,
            Math.min(timeoutMs, Math.max(1, attempt.remainingMs)),
            fetchCtx,
            {
              signal: attempt.signal,
              expectedStatuses: [404],
            },
          );
        } catch (error) {
          if (fetchHttpStatus(error) === 404) {
            throw notFound(
              `Methodology document "${document}" was not found on Eurostat.`,
              {
                reason: 'not_found',
                document,
                recovery: {
                  hint: `Document "${document}" does not exist on Eurostat. Pass dataset_code to resolve a dataset's methodology document automatically, or check relatedDocuments from an existing outline.`,
                },
              },
              { cause: error },
            );
          }
          throw error;
        }
        const html = await response.text();
        return parseEsmsHtml(html, document, url, allowedHosts);
      },
      {
        operation: 'fetchMethodologyDocument',
        context: fetchCtx,
        baseDelayMs: 1000,
        deadlineMs: timeoutMs,
        signal: loadSignal,
      },
    ).catch((error: unknown) => {
      if (loadSignal.aborted) throw error;
      if (
        error instanceof McpError &&
        (error.data?.reason === 'not_found' || error.data?.reason === 'upstream_fault')
      ) {
        throw error;
      }
      if (error instanceof McpError && error.data?.reason === 'retry_deadline_exceeded') {
        const { deadlineMs, elapsedMs, retryAttempts } = error.data as {
          deadlineMs: number;
          elapsedMs: number;
          retryAttempts: number;
        };
        throw timeout(
          `Eurostat's metadata host did not return "${document}" within its ${deadlineMs.toLocaleString('en-US')} ms deadline (${retryAttempts} attempt${retryAttempts === 1 ? '' : 's'}).`,
          {
            reason: 'retry_deadline_exceeded',
            document,
            deadlineMs,
            elapsedMs,
            retryAttempts,
            retryable: true,
            recovery: {
              hint: "Eurostat's metadata host did not respond within the request deadline. Retry in a few minutes.",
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
      const recovery = methodologyFaultRecovery(status, retryAfter);
      throw (
        upstreamFault(error, "Eurostat's metadata host", `methodology document "${document}"`, {
          document,
          ...(recovery && { recovery }),
        }) ?? error
      );
    });
  }
}

// --- Init/accessor pattern ---

let _service: EurostatMethodologyService | undefined;

export function initEurostatMethodologyService(config: AppConfig, storage: StorageService): void {
  _service = new EurostatMethodologyService(config, storage);
}

export function getEurostatMethodologyService(): EurostatMethodologyService {
  if (!_service) {
    throw new Error(
      'EurostatMethodologyService not initialized — call initEurostatMethodologyService() in setup()',
    );
  }
  return _service;
}
