/**
 * @fileoverview Eurostat Data Service — Statistics API querying plus dataset-scoped SDMX metadata.
 * @module services/eurostat-data/eurostat-data-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { ColumnSchema } from '@cyanheads/mcp-ts-core/canvas';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  requestCancelled,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  BoundedCache,
  defaultIsTransient,
  fetchWithTimeout,
  withExtra,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import {
  CONF_STATUS_COLUMN,
  CONF_STATUS_LABEL_COLUMN,
  CONF_STATUS_LABELS,
  decodeTextValue,
  OBS_FLAG_COLUMN,
  OBS_FLAG_LABEL_COLUMN,
  OBS_FLAG_LABELS,
  OBS_VALUE_COLUMN,
  OBS_VALUE_TEXT_COLUMN,
} from '@/services/eurostat-codelists.js';
import { normalizeFilters } from '@/services/eurostat-filters.js';
import { dataHostFor, isComextDataset } from '@/services/eurostat-hosts.js';
import {
  fetchHttpStatus,
  isTransientHttpStatus,
  upstreamFault,
} from '@/services/eurostat-outage.js';
import {
  diagnoseEmptyRange,
  frequencySpans,
  oneDayRange,
  outsideSpanOf,
  type PeriodCoverage,
  type PeriodRange,
  periodCuts,
  periodFrequency,
} from '@/services/eurostat-periods.js';
import { awaitShared } from '@/services/shared-load.js';
import {
  analyzeEarlierRegions,
  type EarlierGeoVersionsResult,
  type EarlierRegionsAnalysis,
  extractEarlierRegionVersion,
  parseEarlierGeoRegionsXml,
} from './earlier-regions.js';
import {
  extractReplacementDataset,
  normalizeDescriptionHtml,
  parseSdmxConstraint,
  parseSdmxDataflowStatus,
  parseSdmxDatasetMetadata,
  parseSdmxDimensionOrder,
  type SdmxDatasetMetadata,
} from './sdmx-metadata.js';
import {
  type DatasetMeta,
  type DatasetStatus,
  type DatasetStatusResult,
  DIMENSION_GEO_LEVEL_VALUES,
  type DimensionGeoLevel,
  type DimensionValue,
  type DimensionValuesResult,
  type GeoLevel,
  type JsonStatResponse,
  type ListedValue,
  type NoResultsDiagnosis,
  OBS_CAP,
  type Observation,
  type ObservationRow,
  type OutsideSpan,
  type QueryExecution,
  type StatisticsDeadlineData,
  type UnmatchedValues,
} from './types.js';

/** Separator between the observation flag and the confidentiality status inside a JSON-stat status. */
const CONF_SEPARATOR = '|';

/** A Statistics API error label that names one of the two period parameters. */
const PERIOD_PARAM_LABEL = /'(since|until)TimePeriod'/;

/**
 * Eurostat's refusal of two time selections in one request — a time-dimension filter
 * beside a period parameter, or `time` beside `time_period`. Its label names the period
 * parameters too, so it is matched ahead of {@link PERIOD_PARAM_LABEL}. The match is
 * anchored on a time parameter because the same wording refuses `geo` beside `geoLevel`,
 * which is not a time conflict.
 */
const TIME_SELECTION_CONFLICT_LABEL =
  /'(?:TIME|TIME_PERIOD|\w+TimePeriod)' parameter.*cannot be set at the same time/;

/**
 * How the label of Eurostat's asynchronous refusal starts. Its status and id (413, 413)
 * are those of `EXTRACTION_TOO_BIG`, so the label is the only mark of it.
 */
const ASYNCHRONOUS_RESPONSE_LABEL = 'ASYNCHRONOUS_RESPONSE';

/** Statistics statuses with their own domain handling when the diagnostic body is available. */
const MODELED_STATISTICS_STATUSES = [400, 404, 413];

/**
 * `withRetry`'s transient check for a Statistics API request: the framework default,
 * except for `async_response`. That refusal is a `ServiceUnavailable` the caller may
 * repeat, but a resend seconds later meets it again — Eurostat serves the identical
 * query only once it has prepared the extraction, minutes later — so it ends the
 * request as answered.
 */
function isTransientStatisticsFailure(error: unknown): boolean {
  if (error instanceof McpError && error.data?.reason === 'async_response') return false;
  return defaultIsTransient(error);
}

/** Quote an upstream label as a sentence: one closing period, whether or not Eurostat sent one. */
function asSentence(label: string): string {
  const trimmed = label.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * Statistics API controls, keyed lower-case since Eurostat reads them in any case, with
 * the tool input that sets each — none for `format`, which is always JSON. A filter key
 * naming one would change the request's language, time selection, or geography level
 * while bypassing that input's validation, or override it when it is set.
 */
const CONTROL_INPUTS = new Map<string, string | undefined>([
  ['lang', 'lang'],
  ['format', undefined],
  ['geolevel', 'geo_level'],
  ['sincetimeperiod', 'since_period'],
  ['untiltimeperiod', 'until_period'],
  ['lasttimeperiod', 'last_n_periods'],
]);

/**
 * Filter keys that select the time dimension itself, lower-case. Valid on a query though no
 * structure lists them: the key order excludes time.
 */
export const TIME_DIMENSION_KEYS: ReadonlySet<string> = new Set(['time', 'time_period']);

/** The dataset-scoped SDMX 2.1 structure resources read from Eurostat. */
type SdmxStructureResource = 'contentconstraint' | 'dataflow' | 'dataflow-status' | 'datastructure';

/** Maximum time allowed for a lightweight single-dataset status check (`?references=none`). */
const STATUS_TIMEOUT_MS = 5_000;

/** Maximum time allowed for a single compressed `ESTAT:GEO` codelist read. */
const GEO_CODELIST_TIMEOUT_MS = 10_000;

/** Single cache key for the global `ESTAT:GEO` earlier-region version map. */
const EARLIER_GEO_CACHE_KEY = 'ESTAT:GEO';

/** Byte budget for the `ESTAT:GEO` earlier-region map (~45 KB retained). */
const EARLIER_GEO_CACHE_MAX_BYTES = 1 * 1024 * 1024;

/**
 * How long a dataset's parsed metadata and its dimension order are reused, each from
 * its own read. Eurostat publishes data at 11:00 and 23:00 Brussels time, so an hour
 * bounds how stale a constraint's period list or `lastUpdated` can get while sparing
 * repeat calls the dataflow download — 23 MB for `DS-045409`.
 */
const METADATA_CACHE_TTL_MS = 60 * 60 * 1000;

/**
 * Estimated bytes of parsed metadata held at once, least recently used evicted first.
 * The bound is on size because entries differ by three orders of magnitude: a
 * main-host dataset holds a few KB, `DS-045409`'s 37,069 labelled product codes
 * about 13.5 MB (measured retained heap; {@link estimateMetadataBytes} puts it at
 * 13.8 MB). A dataset estimated past the whole budget is answered but not kept.
 */
const METADATA_CACHE_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Upper-end estimate of one entry's retained heap: two bytes per character of every
 * code and label (a label outside Latin-1 is stored at two bytes a character), plus
 * a fixed cost per value and per entry for the objects that hold them.
 */
function estimateMetadataBytes({ meta, valuesByDimension }: SdmxDatasetMetadata): number {
  let bytes = 4_096;
  if (meta.description) bytes += 2 * meta.description.length;
  if (meta.metadataUrl) bytes += 2 * meta.metadataUrl.length;
  if (meta.notes) {
    for (const { label, url } of meta.notes) bytes += 2 * (label.length + url.length) + 100;
  }
  for (const values of Object.values(valuesByDimension)) {
    for (const { code, label, level } of values) {
      bytes += 2 * (code.length + label.length + (level?.length ?? 0)) + 100;
    }
  }
  return bytes;
}

/** {@link estimateMetadataBytes}'s measure for a dimension order. */
function estimateOrderBytes(order: readonly string[]): number {
  return order.reduce((bytes, dimension) => bytes + 2 * dimension.length + 100, 256);
}

/** {@link estimateMetadataBytes}'s measure for a cached dataflow status. */
function estimateStatusBytes(status: DatasetStatus): number {
  return (
    128 +
    2 *
      ((status.lastUpdated?.length ?? 0) +
        (status.metadataUrl?.length ?? 0) +
        (status.replacedBy?.length ?? 0))
  );
}

/** The cache key of a dataset: Eurostat matches codes in any case, so it is lowercased. */
function metadataKey(datasetCode: string): string {
  return `${dataHostFor(datasetCode)} ${datasetCode.toLowerCase()}`;
}

/** The dataflow and constraint load, shared by every caller of the dataset. */
interface MetadataPart {
  /** {@link estimateMetadataBytes} of the settled parse; absent while the load is in flight. */
  bytes?: number;
  expiresAt: number;
  load: Promise<SdmxDatasetMetadata>;
}

/** A settled, non-empty dimension order read from the structure definition. */
interface OrderPart {
  bytes: number;
  /** Unlabelled codes for refused queries, expired and evicted with the order. */
  constraint?: Map<string, string[]>;
  expiresAt: number;
  value: readonly string[];
}

/** A settled lightweight status read from the dataflow record. */
interface StatusPart {
  bytes: number;
  expiresAt: number;
  value: Readonly<DatasetStatus>;
}

/** One dataset's cached reads. An entry holds at least one part. */
interface MetadataCacheEntry {
  metadata?: MetadataPart;
  order?: OrderPart;
  status?: StatusPart;
}

/** Freeze a parsed structure all the way down, so no caller can edit a cached entry. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/**
 * Filter values the reply matched to nothing, compared case-insensitively
 * against each filtered dimension's `category.index`.
 *
 * Eurostat drops an unmatched value from the index rather than failing, and a
 * dimension keeps `size` ≥ 1 as long as one value beside it matched — so `size`
 * alone misses `geo=DE,XX`. It also matches codes in any case (`geo=de` comes
 * back as `DE`), which the comparison mirrors — for the dimension key too, since
 * `GEO=DE` is answered under `geo`. Values are reported under the key and in the
 * spelling sent, each once. A filtered dimension the reply does not describe at all
 * is skipped: there is nothing to compare against, and guessing would invent a
 * mismatch.
 */
export function findUnmatchedValues(
  sent: Record<string, string[]>,
  data: JsonStatResponse,
): UnmatchedValues | undefined {
  const unmatched: UnmatchedValues = {};
  for (const [key, values] of Object.entries(sent)) {
    const dim = data.id?.find((id) => id.toLowerCase() === key.toLowerCase());
    const index = dim === undefined ? undefined : data.dimension?.[dim]?.category?.index;
    if (!index) continue;
    const known = new Set(Object.keys(index).map((code) => code.toLowerCase()));
    const missing = [...new Set(values)].filter((v) => !known.has(v.toLowerCase()));
    if (missing.length > 0) unmatched[key] = missing;
  }
  return Object.keys(unmatched).length > 0 ? unmatched : undefined;
}

/**
 * The dimensions whose values the query selects, as the reply names them: each filtered
 * dimension but time, matched to its key in any case, and `geo` under `geo_level`.
 */
function selectedDimensions(
  sent: Record<string, string[]>,
  geoLevel: GeoLevel | undefined,
  data: JsonStatResponse,
): string[] {
  const keys = Object.keys(sent).filter((key) => !TIME_DIMENSION_KEYS.has(key.toLowerCase()));
  return (data.id ?? []).filter(
    (dim) =>
      (geoLevel !== undefined && dim === 'geo') ||
      keys.some((key) => key.toLowerCase() === dim.toLowerCase()),
  );
}

/**
 * Values the query selects that the reply lists but no cell of the match carries, from the
 * codes no cell reaches in each dimension {@link selectedDimensions} names.
 *
 * Filter values follow {@link findUnmatchedValues}'s rules — key and value matched in any
 * case, reported under the key and in the spelling sent, each once — and the two never
 * share a value: one has no index entry, the other has an entry and no cell. Under
 * `geo_level`, which sends no `geo` value, every `geo` code of the level without a cell is
 * listed, in index order.
 */
function findEmptyValues(
  sent: Record<string, string[]>,
  geoLevel: GeoLevel | undefined,
  data: JsonStatResponse,
  emptyCodes: Map<string, string[]>,
): Record<string, string[]> | undefined {
  const empty: Record<string, string[]> = {};
  for (const [key, values] of Object.entries(sent)) {
    const dim = data.id?.find((id) => id.toLowerCase() === key.toLowerCase());
    const codes = dim === undefined ? undefined : emptyCodes.get(dim);
    if (!codes?.length) continue;
    const lacking = new Set(codes.map((code) => code.toLowerCase()));
    const found = [...new Set(values)].filter((v) => lacking.has(v.toLowerCase()));
    if (found.length > 0) empty[key] = found;
  }
  const geoCodes = geoLevel ? emptyCodes.get('geo') : undefined;
  if (geoCodes?.length) empty.geo = geoCodes;
  return Object.keys(empty).length > 0 ? empty : undefined;
}

/**
 * The frequencies a reply carries. `freq`'s index lists every frequency in the slice,
 * annual beside a `time` dimension that shows only months.
 */
const replyFrequencies = (data: JsonStatResponse): string[] =>
  Object.keys(data.dimension?.freq?.category?.index ?? {});

/**
 * Read an empty match's envelope for why it is empty, without another request.
 *
 * Three signals, which can co-occur: filter values absent from their dimension's
 * index; a `time` dimension of size 0, meaning the requested range selected no
 * period of the dataset, which {@link diagnoseEmptyRange} explains; and, when every
 * dimension matched at least one value, the periods the reply selected — none of
 * which carries a value for the slice.
 */
function diagnoseEmptyMatch(
  data: JsonStatResponse,
  sent: Record<string, string[]>,
  range: PeriodRange,
  coverage: PeriodCoverage,
): NoResultsDiagnosis {
  const unmatchedValues = findUnmatchedValues(sent, data);
  const dims = data.id ?? [];
  const sizes = data.size ?? [];
  const timeDim = dims.indexOf('time');
  const diagnosis: NoResultsDiagnosis = { ...(unmatchedValues && { unmatchedValues }) };
  if (timeDim < 0) return diagnosis;

  if (sizes[timeDim] === 0) {
    diagnosis.emptyRange = diagnoseEmptyRange(range, replyFrequencies(data), coverage);
  } else if (sizes.length === dims.length && sizes.every((size) => size >= 1)) {
    diagnosis.matchedPeriods = Object.entries(data.dimension?.time?.category?.index ?? {})
      .sort(([, a], [, b]) => a - b)
      .map(([code]) => code);
  }
  return diagnosis;
}

/**
 * Split a JSON-stat status into its observation flag and its confidentiality status.
 *
 * JSON-stat publishes no `CONF_STATUS` field, so Eurostat folds that code into the
 * observation status behind a `|`: a confidential cell arrives as `|C` labelled
 * `|confidential`, a provisional one as `p` labelled `provisional`. The `|` is a
 * separator, not part of a code — `sdmx/2.1/codelist/ESTAT/OBS_FLAG` has 42 codes
 * and none contains one — so the left side is the `OBS_FLAG` code and the right the
 * `CONF_STATUS` code, and either side may be empty. The SDMX TSV endpoint carries
 * the same pair around an `@` and the SDMX-CSV rendering publishes them as separate
 * columns; splitting here is what puts a given observation in the same columns
 * whichever endpoint staged it.
 *
 * The response's own label map is split the same way and consulted first, so a
 * localized `OBS_FLAG` label survives (`vorläufig` under `lang=DE`). Eurostat leaves
 * the confidentiality half untranslated, and a half it labels with nothing falls
 * back to the published codelist, then to the bare code.
 */
export function splitStatus(
  code: string,
  labels: Record<string, string>,
): { confStatus?: { code: string; label: string }; flag?: { code: string; label: string } } {
  const rawLabel = labels[code] ?? '';
  const codeSep = code.indexOf(CONF_SEPARATOR);
  const labelSep = rawLabel.indexOf(CONF_SEPARATOR);

  const flagCode = codeSep === -1 ? code : code.slice(0, codeSep);
  const confCode = codeSep === -1 ? '' : code.slice(codeSep + 1);
  const flagLabel = labelSep === -1 ? rawLabel : rawLabel.slice(0, labelSep);
  const confLabel = labelSep === -1 ? '' : rawLabel.slice(labelSep + 1);

  return {
    ...(flagCode && {
      flag: { code: flagCode, label: flagLabel || OBS_FLAG_LABELS[flagCode] || flagCode },
    }),
    ...(confCode && {
      confStatus: {
        code: confCode,
        label: confLabel || CONF_STATUS_LABELS[confCode] || confCode,
      },
    }),
  };
}

/** Run an SDMX parse, reporting a body it cannot read as a non-retryable upstream fault. */
function parseSdmx<T>(datasetCode: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw serviceUnavailable(
      `Eurostat returned malformed SDMX metadata for dataset "${datasetCode}": ${error instanceof Error ? error.message : String(error)}`,
      { reason: 'upstream_fault', datasetCode, retryable: false },
    );
  }
}

export class EurostatDataService {
  /**
   * Each dataset's cached reads, keyed by {@link metadataKey}, so `ds-045409` and
   * `DS-045409` share one entry. Its `metadata` part is the in-flight or settled parse,
   * so concurrent first calls share one download; its `order` part is a settled
   * dimension order. Parts are frozen, each expires {@link METADATA_CACHE_TTL_MS} after
   * its own read, entries are bounded in total by {@link METADATA_CACHE_MAX_BYTES}, and
   * a failed read is dropped rather than cached. Map order is recency order: a hit on
   * either part re-inserts the entry.
   */
  private readonly metadataCache = new Map<string, MetadataCacheEntry>();

  /** Coalesce cold hint reads, abort on the last cancellation. Only metadataCache retains results. */
  private readonly refusalReads = new BoundedCache<SdmxDatasetMetadata | Map<string, string[]>>({
    name: 'eurostat-refusal-reads',
    ttlMs: 0,
    maxBytes: METADATA_CACHE_MAX_BYTES,
  });

  /**
   * Global `ESTAT:GEO` earlier-region version map cache (~45 KB retained, 1 h TTL).
   * Backed by `BoundedCache` so concurrent callers share one fetch while each leaves on
   * its own signal/deadline, and an orphaned load aborts once its last waiter leaves.
   */
  private readonly earlierGeoCache = new BoundedCache<ReadonlyMap<string, string>>({
    name: 'eurostat-earlier-geo',
    ttlMs: METADATA_CACHE_TTL_MS,
    maxBytes: EARLIER_GEO_CACHE_MAX_BYTES,
    sizeOf: (map) => 64 * map.size,
  });

  // config and storage accepted to match the standard service init pattern;
  // this service uses only the Eurostat public API and per-request config.
  // biome-ignore lint/complexity/noUselessConstructor: standard init pattern
  constructor(_config: AppConfig, _storage: StorageService) {}

  private buildUrl(datasetCode: string, params: Record<string, string | string[]>): URL {
    const url = new URL(
      `${dataHostFor(datasetCode)}/statistics/1.0/data/${encodeURIComponent(datasetCode)}`,
    );
    url.searchParams.set('format', 'JSON');
    for (const [key, value] of Object.entries(params)) {
      if (Array.isArray(value)) {
        for (const v of value) url.searchParams.append(key, v);
      } else {
        url.searchParams.set(key, value);
      }
    }
    return url;
  }

  /**
   * One dataset-scoped SDMX 2.1 structure URL — every structure read goes through
   * here, on the host {@link dataHostFor} picks for the code.
   *
   * The structure definition is requested unversioned, which Eurostat answers with
   * the current one. Its version moves with the dataset (`earn_ses_annual`'s is
   * 22.0), and a pinned `/1.0` returns the dataset's first structure instead.
   */
  private buildSdmxUrl(resource: SdmxStructureResource, datasetCode: string): URL {
    const pathResource = resource === 'dataflow-status' ? 'dataflow' : resource;
    const version = resource === 'datastructure' || resource === 'dataflow-status' ? '' : '/1.0';
    const url = new URL(
      `${dataHostFor(datasetCode)}/sdmx/2.1/${pathResource}/ESTAT/${encodeURIComponent(datasetCode)}${version}`,
    );
    if (resource === 'dataflow') {
      url.searchParams.set('references', 'descendants');
      url.searchParams.set('detail', 'referencepartial');
    } else if (resource === 'dataflow-status') {
      url.searchParams.set('references', 'none');
    }
    return url;
  }

  /**
   * `signal` cancels the request. It is the caller's own for a read one caller owns,
   * and undefined for the shared metadata load, which no single caller may cancel.
   */
  private fetchSdmxXml(
    resource: SdmxStructureResource,
    datasetCode: string,
    ctx: Context,
    signal: AbortSignal | undefined,
    timeoutMs = getServerConfig().requestTimeoutMs,
  ): Promise<string> {
    const url = this.buildSdmxUrl(resource, datasetCode).toString();
    const fetchCtx = withExtra(ctx, { endpoint: `sdmx-${resource}`, datasetCode });
    return withRetry(
      async (attempt) => {
        try {
          const response = await fetchWithTimeout(url, timeoutMs, fetchCtx, {
            signal: attempt.signal,
            expectedStatuses: [404],
          });
          return await response.text();
        } catch (error) {
          const status = error instanceof McpError ? error.data?.status : undefined;
          if (status === 404) {
            throw notFound(
              `Dataset "${datasetCode}" was not found in Eurostat's SDMX dataflows. Verify the code with eurostat_search_datasets or eurostat_browse_themes.`,
              { reason: 'not_found', datasetCode },
            );
          }
          throw error;
        }
      },
      {
        operation: 'fetchSdmxMetadata',
        context: fetchCtx,
        baseDelayMs: 1000,
        deadlineMs: timeoutMs,
        ...(signal && { signal }),
      },
    ).catch((error: unknown) => {
      // A read the caller cancelled is the caller's outcome, whatever the last attempt saw.
      if (signal?.aborted) throw error;
      const status = fetchHttpStatus(error);
      const refused =
        resource !== 'dataflow-status' && status !== undefined && status >= 400 && status < 500;
      throw (
        upstreamFault(
          error,
          "Eurostat's SDMX structure endpoint",
          `the ${resource} read of dataset "${datasetCode}"`,
          {
            datasetCode,
            ...(refused && {
              recovery: {
                hint: isTransientHttpStatus(status)
                  ? 'Retry in a few minutes, or use eurostat_query_dataset to read observations from the separate Statistics API.'
                  : 'Use eurostat_query_dataset to read observations, with their dimension codes and labels, from the separate Statistics API.',
              },
            }),
          },
        ) ?? error
      );
    });
  }

  /**
   * The dataset's parsed metadata, from {@link metadataCache} when a live entry holds it.
   *
   * The load is shared by every caller of the dataset, so it runs without a caller's
   * signal and is bounded by its timeouts alone: a caller that cancels stops waiting
   * without failing the others or the entry. The result is frozen and shared; read it,
   * never edit it.
   */
  getSdmxMetadata(datasetCode: string, ctx: Context): Promise<SdmxDatasetMetadata> {
    return awaitShared(ctx.signal, () => {
      const key = metadataKey(datasetCode);
      const entry = this.liveEntry(key);
      if (entry?.metadata) return entry.metadata.load;

      const part: MetadataPart = {
        expiresAt: Date.now() + METADATA_CACHE_TTL_MS,
        load: this.loadSdmxMetadata(datasetCode, ctx).then(deepFreeze),
      };
      if (entry) entry.metadata = part;
      else this.metadataCache.set(key, { metadata: part });
      part.load.then(
        (metadata) => {
          part.bytes = estimateMetadataBytes(metadata);
          this.cacheMetadataStatus(key, metadata.meta);
          if (part.bytes > METADATA_CACHE_MAX_BYTES) this.dropPart(key, part);
          else this.evictToBudget();
        },
        () => this.dropPart(key, part),
      );
      return part.load;
    });
  }

  private cacheMetadataStatus(key: string, meta: DatasetMeta): void {
    const replacedBy = extractReplacementDataset(meta.description);
    this.cacheStatus(key, {
      ...(meta.lastUpdated && { lastUpdated: meta.lastUpdated }),
      ...(meta.metadataUrl && { metadataUrl: meta.metadataUrl }),
      ...(replacedBy && { replacedBy }),
    });
  }

  /**
   * Reuse warm metadata, otherwise read the constraint first. A cold dataflow can be
   * tens of MB. Only fetch it for missing dimensions or labels, under the same caller
   * deadline, without joining a diagnostic request to the shared metadata loader.
   */
  async getRefusalValues(
    datasetCode: string,
    ctx: Context,
    signal: AbortSignal,
    loadTimeoutMs: number,
    needsDataflow: (constraint: Map<string, string[]>) => boolean,
  ): Promise<SdmxDatasetMetadata | Map<string, string[]>> {
    const key = metadataKey(datasetCode);
    const entry = this.liveEntry(key);
    const warm = entry?.metadata;
    if (warm) return warm.load;
    const read = async (resource: 'contentconstraint' | 'dataflow', shared: AbortSignal) => {
      shared.throwIfAborted();
      // Each waiter owns its remaining time. The first caller can leave before the others.
      const xml = await this.fetchSdmxXml(resource, datasetCode, ctx, shared, loadTimeoutMs);
      shared.throwIfAborted();
      return xml;
    };
    const order = entry?.order;
    const constraint =
      order?.constraint ??
      (await this.refusalReads.getOrLoad(
        `constraint:${key}`,
        async (shared) => {
          const xml = await read('contentconstraint', shared);
          const lists = parseSdmx(datasetCode, () => parseSdmxConstraint(xml, datasetCode));
          for (const codes of lists.values()) Object.freeze(codes);
          const current = this.liveEntry(key);
          if (current?.order && !current.order.constraint && !current.metadata && lists.size) {
            current.order.constraint = lists;
            current.order.bytes += 2 * xml.length;
            for (const codes of lists.values()) current.order.bytes += estimateOrderBytes(codes);
            this.evictToBudget();
          }
          return lists;
        },
        { signal },
      ));
    if (!(constraint instanceof Map)) return constraint;
    if (!needsDataflow(new Map(constraint))) return new Map(constraint);
    if (entry?.metadata) return entry.metadata.load;
    return this.refusalReads.getOrLoad(
      `dataflow:${key}`,
      async (shared) => {
        const flow = await read('dataflow', shared);
        const parsed = parseSdmx(datasetCode, () =>
          structuredClone(parseSdmxDatasetMetadata(flow, constraint, datasetCode)),
        );
        const current = this.liveEntry(key);
        if (current?.order?.constraint === constraint && !current.metadata) {
          const bytes = estimateMetadataBytes(parsed);
          if (bytes <= METADATA_CACHE_MAX_BYTES) {
            current.metadata = {
              bytes,
              expiresAt: current.order.expiresAt,
              load: Promise.resolve(deepFreeze(parsed)),
            };
            delete current.order.constraint;
            current.order.bytes = estimateOrderBytes(current.order.value);
            this.cacheMetadataStatus(key, parsed.meta);
            this.evictToBudget();
          }
        }
        return parsed;
      },
      { signal },
    );
  }

  /**
   * Read lightweight status (`lastUpdated` and any replacement dataset) for `datasetCode`.
   *
   * Returns the cached `status` part (populated by an earlier status check or full metadata load)
   * with zero extra requests when warm. Otherwise issues a single `?references=none` dataflow
   * read with no retries, bounded by `Math.min(5_000, deadlineMs ?? 5_000)`. Non-abort failures
   * degrade to `{ checked: false }` without caching; caller cancellation is always rethrown.
   */
  async getDatasetStatus(
    datasetCode: string,
    ctx: Context,
    deadlineMs?: number,
  ): Promise<DatasetStatusResult> {
    if (ctx.signal.aborted) {
      throw requestCancelled('The request was cancelled while checking Eurostat dataset status.');
    }
    const key = metadataKey(datasetCode);
    const cached = this.liveEntry(key)?.status;
    if (cached) return { checked: true, ...cached.value };

    const timeoutMs =
      deadlineMs === undefined ? STATUS_TIMEOUT_MS : Math.min(STATUS_TIMEOUT_MS, deadlineMs);
    if (timeoutMs <= 0) return { checked: false };

    const url = this.buildSdmxUrl('dataflow-status', datasetCode).toString();
    const fetchCtx = withExtra(ctx, { endpoint: 'sdmx-dataflow-status', datasetCode });
    try {
      const response = await fetchWithTimeout(url, timeoutMs, fetchCtx, {
        signal: ctx.signal,
        // Best-effort secondary check: HTTP failures degrade to `{ checked: false }` rather
        // than failing the primary call, so log common statuses at debug.
        expectedStatuses: [400, 403, 404, 429, 500, 502, 503, 504],
      });
      const xml = await response.text();
      const status = parseSdmxDataflowStatus(xml, datasetCode);
      this.cacheStatus(key, status);
      this.evictToBudget();
      return { checked: true, ...status };
    } catch (error) {
      if (
        ctx.signal.aborted ||
        (error instanceof McpError && error.code === JsonRpcErrorCode.RequestCancelled)
      ) {
        throw error;
      }
      ctx.log.debug('Could not check Eurostat dataset status', {
        datasetCode,
        error: error instanceof Error ? error.message : String(error),
      });
      return { checked: false };
    }
  }

  /**
   * Read the global `ESTAT:GEO` codelist's earlier-region version markers (`code -> version`).
   *
   * Returns the cached map (1 h TTL, ~45 KB retained) with zero extra requests when warm.
   * Concurrent callers share one compressed fetch (`?compressed=true`) through `BoundedCache`:
   * each caller leaves on its own abort or tighter deadline without failing the others, while
   * the last waiter leaving aborts an orphaned stalled load so subsequent calls recover at once.
   * Non-abort failures degrade to `{ checked: false }` without caching; caller cancellation
   * (`ctx.signal.aborted`) is always rethrown.
   */
  async getEarlierGeoRegionVersions(
    ctx: Context,
    deadlineMs?: number,
  ): Promise<EarlierGeoVersionsResult> {
    if (ctx.signal.aborted) {
      throw requestCancelled(
        'The request was cancelled while checking Eurostat earlier NUTS region versions.',
      );
    }
    const cached = this.earlierGeoCache.get(EARLIER_GEO_CACHE_KEY);
    if (cached) {
      return { checked: true, versions: cached };
    }

    const timeoutMs =
      deadlineMs === undefined
        ? GEO_CODELIST_TIMEOUT_MS
        : Math.min(GEO_CODELIST_TIMEOUT_MS, deadlineMs);
    if (timeoutMs <= 0) return { checked: false };

    const deadlineAbort = new AbortController();
    const timer = setTimeout(
      () =>
        deadlineAbort.abort(
          new DOMException(
            `ESTAT:GEO codelist check exceeded ${timeoutMs}ms budget.`,
            'TimeoutError',
          ),
        ),
      timeoutMs,
    );
    const waitSignal = AbortSignal.any([ctx.signal, deadlineAbort.signal]);
    try {
      const versions = await this.earlierGeoCache.getOrLoad(
        EARLIER_GEO_CACHE_KEY,
        (loadSignal) => this.loadEarlierGeoRegionVersions(ctx, loadSignal),
        { signal: waitSignal },
      );
      return { checked: true, versions };
    } catch (error) {
      if (ctx.signal.aborted) {
        throw error instanceof McpError && error.code === JsonRpcErrorCode.RequestCancelled
          ? error
          : requestCancelled(
              'The request was cancelled while checking Eurostat earlier NUTS region versions.',
              undefined,
              { cause: error },
            );
      }
      ctx.log.debug('Could not check Eurostat earlier NUTS region versions', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { checked: false };
    } finally {
      clearTimeout(timer);
    }
  }

  private async loadEarlierGeoRegionVersions(
    ctx: Context,
    loadSignal: AbortSignal,
  ): Promise<ReadonlyMap<string, string>> {
    const url = `${getServerConfig().baseUrl}/sdmx/2.1/codelist/ESTAT/GEO/latest?compressed=true`;
    const fetchCtx = withExtra(ctx, { endpoint: 'sdmx-codelist-geo' });
    const response = await fetchWithTimeout(url, GEO_CODELIST_TIMEOUT_MS, fetchCtx, {
      signal: loadSignal,
      expectedStatuses: [400, 403, 404, 429, 500, 502, 503, 504],
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const xml =
      bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
        ? await gunzipToString(bytes)
        : new TextDecoder('utf-8').decode(bytes);
    return parseEarlierGeoRegionsXml(xml);
  }

  /**
   * Resolve the ESMS/SIMS `metadataUrl` (`ESMS_HTML` annotation) for `datasetCode`.
   *
   * Reuses the cached `status` part (populated by `getDatasetInfo`, `getDimensionValues`,
   * `getDatasetStatus`, or an earlier call here) with zero upstream requests when warm,
   * including returning `undefined` when a cached status showed no `ESMS_HTML` link.
   * On miss, fetches `sdmx/2.1/dataflow/ESTAT/{code}?references=none` with full retry and
   * timeout handling, caches the parsed status on success (never on failure), and throws
   * `not_found`, `upstream_fault`, or `retry_deadline_exceeded` on failure.
   */
  async getDatasetMetadataUrl(datasetCode: string, ctx: Context): Promise<string | undefined> {
    if (ctx.signal.aborted) {
      throw requestCancelled(
        `The request was cancelled while resolving metadata for dataset "${datasetCode}".`,
      );
    }
    const key = metadataKey(datasetCode);
    const cached = this.liveEntry(key)?.status;
    if (cached) return cached.value.metadataUrl;

    let xml: string;
    try {
      xml = await this.fetchSdmxXml('dataflow-status', datasetCode, ctx, ctx.signal);
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      if (error instanceof McpError && error.data?.reason === 'retry_deadline_exceeded') {
        const { deadlineMs, elapsedMs, retryAttempts } = error.data as {
          deadlineMs: number;
          elapsedMs: number;
          retryAttempts: number;
        };
        throw timeout(
          `Eurostat's SDMX structure endpoint did not return dataset "${datasetCode}" within its ${deadlineMs.toLocaleString('en-US')} ms deadline (${retryAttempts} attempt${retryAttempts === 1 ? '' : 's'}).`,
          {
            reason: 'retry_deadline_exceeded',
            datasetCode,
            deadlineMs,
            elapsedMs,
            retryAttempts,
            retryable: true,
          },
          { cause: error },
        );
      }
      throw error;
    }

    const status = parseSdmx(datasetCode, () => parseSdmxDataflowStatus(xml, datasetCode));
    this.cacheStatus(key, status);
    this.evictToBudget();
    return status.metadataUrl;
  }

  /** Store a settled lightweight status in {@link metadataCache} for {@link METADATA_CACHE_TTL_MS}. */
  private cacheStatus(key: string, status: DatasetStatus): void {
    const value = Object.freeze(structuredClone(status));
    const part: StatusPart = {
      bytes: estimateStatusBytes(value),
      expiresAt: Date.now() + METADATA_CACHE_TTL_MS,
      value,
    };
    const entry = this.liveEntry(key);
    if (entry) entry.status = part;
    else this.metadataCache.set(key, { status: part });
  }

  /**
   * `key`'s entry, its expired parts dropped and the entry moved to the most recent
   * position, or `undefined` when it holds no live part.
   */
  private liveEntry(key: string): MetadataCacheEntry | undefined {
    const entry = this.metadataCache.get(key);
    if (!entry) return;
    this.metadataCache.delete(key);
    const now = Date.now();
    if (entry.metadata && entry.metadata.expiresAt <= now) delete entry.metadata;
    if (entry.order && entry.order.expiresAt <= now) delete entry.order;
    if (entry.status && entry.status.expiresAt <= now) delete entry.status;
    if (!entry.metadata && !entry.order && !entry.status) return;
    this.metadataCache.set(key, entry);
    return entry;
  }

  /** Drop `part` from `key`'s entry if the entry still holds it, and the entry once it holds none. */
  private dropPart(key: string, part: MetadataPart | OrderPart | StatusPart): void {
    const entry = this.metadataCache.get(key);
    if (entry?.metadata === part) delete entry.metadata;
    else if (entry?.order === part) delete entry.order;
    else if (entry?.status === part) delete entry.status;
    else return;
    if (!entry.metadata && !entry.order && !entry.status) this.metadataCache.delete(key);
  }

  /**
   * Drop entries, least recently used first, until the estimated total of their parts
   * fits {@link METADATA_CACHE_MAX_BYTES}. An entry whose metadata load is still in
   * flight has no size yet and is kept, so concurrent callers of it still share one
   * download.
   */
  private evictToBudget(): void {
    const sizeOf = ({ metadata, order, status }: MetadataCacheEntry) =>
      (metadata?.bytes ?? 0) + (order?.bytes ?? 0) + (status?.bytes ?? 0);
    let total = 0;
    for (const entry of this.metadataCache.values()) total += sizeOf(entry);
    for (const [key, entry] of this.metadataCache) {
      if (total <= METADATA_CACHE_MAX_BYTES) break;
      if (entry.metadata && entry.metadata.bytes === undefined) continue;
      this.metadataCache.delete(key);
      total -= sizeOf(entry);
    }
  }

  /**
   * Download and parse one dataset's dataflow structure and content constraint.
   *
   * The dataflow carries a label for every code the dataset uses, so it is the one
   * structure read that scales with the dataset — 23 MB, uncompressed, for the CN8
   * collection — and it alone gets `EUROSTAT_METADATA_TIMEOUT_MS`.
   */
  private async loadSdmxMetadata(datasetCode: string, ctx: Context): Promise<SdmxDatasetMetadata> {
    const { metadataTimeoutMs } = getServerConfig();
    const [dataflowXml, constraintXml] = await Promise.all([
      this.fetchSdmxXml('dataflow', datasetCode, ctx, undefined, metadataTimeoutMs),
      this.fetchSdmxXml('contentconstraint', datasetCode, ctx, undefined),
    ]);
    /**
     * The parse's strings are slices of the response bodies, and a slice keeps its
     * whole source string alive: kept as parsed, a `DS-045409` entry pins the 23 MB
     * dataflow body and retains 52 MB instead of 13.5 MB. Cloning copies every string
     * out, so the bodies are freed once the load ends.
     */
    return parseSdmx(datasetCode, () =>
      structuredClone(parseSdmxDatasetMetadata(dataflowXml, constraintXml, datasetCode)),
    );
  }

  /**
   * One Statistics API request, retried on transient failures. Unmodeled HTTP failures
   * and an unreachable host surface as `upstream_fault`; the caller's cancellation
   * and Eurostat's asynchronous refusal keep their own outcomes.
   *
   * A request that outlasts the deadline fails as `retry_deadline_exceeded`, named for
   * the dataset and carrying {@link StatisticsDeadlineData}: whether the last request had
   * its headers tells a deadline that cut Eurostat off while it prepared the extraction
   * from one that cut the answer arriving.
   */
  private fetchJson(url: URL, datasetCode: string, ctx: Context): Promise<JsonStatResponse> {
    const { requestTimeoutMs } = getServerConfig();
    const fetchCtx = withExtra(ctx, { endpoint: 'statistics-data' });
    let headersReceived = false;
    return withRetry(
      async (attempt) => {
        headersReceived = false;
        let response: Awaited<ReturnType<typeof fetchWithTimeout>>;
        try {
          response = await fetchWithTimeout(url.toString(), requestTimeoutMs, fetchCtx, {
            signal: attempt.signal,
            // 400 (invalid dimension / conflicting params), 404 (unknown dataset) and 413
            // (an extraction Eurostat will not serve now) are modeled outcomes reclassified
            // below into the declared error contract, not service failures — log them at
            // debug. The thrown McpError is unchanged.
            expectedStatuses: MODELED_STATISTICS_STATUSES,
          });
        } catch (err) {
          if (err instanceof McpError && fetchHttpStatus(err) !== undefined) {
            headersReceived = true;
            const body = err.data?.body;
            if (typeof body === 'string') {
              let parsed: JsonStatResponse | undefined;
              try {
                parsed = JSON.parse(body);
              } catch {
                // The captured body can be truncated, unreadable, or non-JSON.
              }
              // A modeled refusal takes precedence. Otherwise the HTTP answer controls
              // retrying, even when the diagnostic body carries another status.
              if (parsed) this.checkResponseErrors(parsed, url.toString(), true);
            }
          }
          throw err;
        }
        headersReceived = true;
        const text = await response.text();
        if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text)) {
          throw serviceUnavailable(
            'Eurostat Statistics API returned HTML instead of JSON — likely rate-limited or temporarily unavailable.',
          );
        }
        let parsed: JsonStatResponse;
        try {
          parsed = JSON.parse(text) as JsonStatResponse;
        } catch {
          throw serviceUnavailable(
            `Eurostat Statistics API returned unparseable response. Response excerpt: ${text.slice(0, 200)}`,
          );
        }
        this.checkResponseErrors(parsed, url.toString());
        return parsed;
      },
      {
        operation: 'fetchJsonStat',
        context: fetchCtx,
        baseDelayMs: 1000,
        signal: ctx.signal,
        deadlineMs: requestTimeoutMs,
        isTransient: isTransientStatisticsFailure,
      },
    ).catch((error: unknown) => {
      if (ctx.signal.aborted) throw error;
      if (error instanceof McpError && error.data?.reason === 'retry_deadline_exceeded') {
        const { deadlineMs, elapsedMs, retryAttempts } = error.data as {
          deadlineMs: number;
          elapsedMs: number;
          retryAttempts: number;
        };
        throw timeout(
          `Eurostat's Statistics API did not complete a query of dataset "${datasetCode}" within its ${deadlineMs.toLocaleString('en-US')} ms deadline (${retryAttempts} attempt${retryAttempts === 1 ? '' : 's'}).`,
          {
            reason: 'retry_deadline_exceeded',
            datasetCode,
            deadlineMs,
            elapsedMs,
            retryAttempts,
            headersReceived,
          } satisfies StatisticsDeadlineData,
          { cause: error },
        );
      }
      const status = fetchHttpStatus(error);
      if (status !== undefined && MODELED_STATISTICS_STATUSES.includes(status)) throw error;
      throw (
        upstreamFault(error, "Eurostat's Statistics API", `a query of dataset "${datasetCode}"`, {
          datasetCode,
        }) ?? error
      );
    });
  }

  private checkResponseErrors(data: JsonStatResponse, url: string, hasHttpFailure = false): void {
    const firstError = Array.isArray(data.error) ? data.error[0] : undefined;

    /**
     * A refusal to serve the query now. Eurostat sends two, both with status 413 and id
     * 413 — an error-array item on HTTP 413, or a warning object on HTTP 200 — and only
     * the label tells them apart. `ASYNCHRONOUS_RESPONSE` means Eurostat is preparing
     * the extraction in the background and serves the identical query minutes later,
     * so it is `async_response`, retryable by the caller (never by {@link fetchJson}'s
     * loop). Any other label — `EXTRACTION_TOO_BIG` with its estimated row count, or one
     * this server does not know — is `extraction_too_big`: the same query re-run
     * re-triggers it, so the caller has to narrow it. The dimensions to narrow by are
     * the dataset's own, which the tool names; this message cannot, since a refusal
     * carries no dimension list.
     */
    const refusal = [data.warning, firstError].find((reply) => reply?.status === 413);
    if (refusal?.label.startsWith(ASYNCHRONOUS_RESPONSE_LABEL)) {
      throw serviceUnavailable(
        `Eurostat is preparing the extraction for this query in the background and has not served it yet (${refusal.label}).`,
        { reason: 'async_response', url, retryable: true },
      );
    }
    if (refusal) {
      throw serviceUnavailable(
        `Eurostat refused the query as too large to serve (${refusal.label}). Add dimension filters or a narrower period range to reduce the result size, then retry.`,
        { reason: 'extraction_too_big', url, retryable: false },
      );
    }

    // Error responses
    if (firstError) {
      const err = firstError;
      if (err.status === 200 && err.id === 100) {
        throw notFound(
          `Eurostat returned no observations for this query. Verify the dimension filters with eurostat_get_dimension_values and keep the period range inside the dataset's coverage.`,
          { reason: 'no_results', eurostatError: err },
        );
      }
      if (err.status === 404) {
        throw notFound(
          `Dataset not found. Eurostat error: ${asSentence(err.label)} Verify the dataset code with eurostat_search_datasets or eurostat_browse_themes.`,
          { reason: 'not_found', eurostatError: err },
        );
      }
      if (err.status === 400) {
        if (err.id === 150) {
          throw validationError(
            `Invalid dimension code. Eurostat error: ${asSentence(err.label)} Use eurostat_get_dataset_info to see valid dimensions for this dataset.`,
            { reason: 'invalid_dimension', eurostatError: err },
          );
        }
        if (TIME_SELECTION_CONFLICT_LABEL.test(err.label)) {
          throw validationError(`Bad request. Eurostat error: ${asSentence(err.label)}`, {
            reason: 'conflicting_params',
            eurostatError: err,
            recovery: {
              hint: 'Eurostat takes one time selection per request: keep one of filters.time, filters.time_period, since_period/until_period, or last_n_periods.',
            },
          });
        }
        // Eurostat's own refusal of a period literal: error id 140 for one it cannot parse
        // as a time filter, or a generic 400 whose label names the period parameter.
        if (err.id === 140 || PERIOD_PARAM_LABEL.test(err.label)) {
          throw validationError(
            `Eurostat rejected the period range. Eurostat error: ${asSentence(err.label)}`,
            {
              reason: 'invalid_period',
              eurostatError: err,
            },
          );
        }
        throw validationError(`Bad request. Eurostat error: ${asSentence(err.label)}`, {
          reason: 'conflicting_params',
          eurostatError: err,
        });
      }
      if (!hasHttpFailure) {
        throw serviceUnavailable(`Eurostat API error ${err.status}: ${asSentence(err.label)}`, {
          reason: 'upstream_fault',
          status: err.status,
          retryable: isTransientHttpStatus(err.status),
          eurostatError: err,
        });
      }
    }
  }

  /** Strides for a JSON-stat linear index: stride[i] = product of sizes[i+1..n-1]. */
  private computeStrides(sizes: number[]): number[] {
    const strides: number[] = new Array(sizes.length).fill(1) as number[];
    for (let i = sizes.length - 2; i >= 0; i--) {
      // noUncheckedIndexedAccess: bounds are [0..sizes.length-2], so i+1 is safe
      strides[i] = (strides[i + 1] ?? 1) * (sizes[i + 1] ?? 1);
    }
    return strides;
  }

  /**
   * Count the response's populated cells without decoding them.
   *
   * `decodeObservations` stops at its preview bound, so the totals reported alongside a
   * preview cannot be derived from the decoded array. This walks the `value`/`status` key
   * maps instead — one pass, no per-observation object — so the caller is told how large
   * the whole match is, how much of it is missing, and which periods it spans, whatever
   * the preview bound. Cell membership matches the decoder exactly: a cell counts when it appears in
   * either map at an in-range linear index, and counts as missing when no numeric value
   * accompanies it. `queryDataset` also reads `obsCount` reaching zero as the no-results
   * condition, so one count decides both what the response reports and whether there is a
   * response at all.
   *
   * The same pass counts the cells the match lacks. A series is one combination of the
   * non-time coordinates — a cell's linear index with its time coordinate removed — and a
   * series with at least one cell lacks each period of a frequency it carries in which it
   * has no cell in either map, inside that frequency's populated span: from its first to
   * its latest period with a cell in any series ({@link frequencySpans}). A period outside
   * the span is one no series has a cell in — a host padding the range, a slice that starts
   * later or lags the dataset — and is returned in `outsideSpans` rather than counted.
   * Frequency is the period code's shape ({@link periodFrequency}), so a monthly series
   * beside an annual one lacks none of the annual periods, and a code of no known shape is a
   * period no series lacks.
   *
   * It also records, for each dimension in `tracked`, which index positions a cell reaches,
   * and returns the codes at the positions none does.
   */
  private scanCells(
    data: JsonStatResponse,
    tracked: readonly string[] = [],
  ): {
    absentCellCount: number;
    absentSeries?: { affected: number; total: number };
    earlierRegionsAnalysis?: EarlierRegionsAnalysis;
    /** Per tracked dimension the reply carries, the index codes no cell reaches, in index order. */
    emptyCodes: Map<string, string[]>;
    hasDefinitionDiffersFlag: boolean;
    latestWithCell?: string;
    missingObsCount: number;
    obsCount: number;
    outsideSpans: OutsideSpan[];
    timeCodes: string[];
    unpopulatedPeriods: string[];
  } {
    const dims = data.id ?? [];
    const sizes = data.size ?? [];
    const value = data.value ?? {};
    const status = data.status ?? {};
    const totalCells = sizes.reduce((a, b) => a * b, 1);
    const strides = this.computeStrides(sizes);

    const timeDim = dims.indexOf('time');
    const timeStride = timeDim >= 0 ? (strides[timeDim] ?? 1) : 1;
    const timeSize = timeDim >= 0 ? (sizes[timeDim] ?? 0) : 0;
    const timeSeen = new Uint8Array(timeSize);

    const timeIndex = data.dimension?.time?.category?.index ?? {};
    const timeCodeAt: string[] = new Array(timeSize) as string[];
    for (const [code, pos] of Object.entries(timeIndex)) {
      if (pos >= 0 && pos < timeSize) timeCodeAt[pos] = code;
    }

    const geoDim = dims.indexOf('geo');
    const geoStride = geoDim >= 0 ? (strides[geoDim] ?? 1) : 1;
    const geoSize = geoDim >= 0 ? (sizes[geoDim] ?? 0) : 0;
    const geoCodeAt: string[] = [];
    const geoVersionByCode = new Map<string, string>();
    if (geoDim >= 0 && geoSize > 0) {
      const geoIndex = data.dimension?.geo?.category?.index ?? {};
      const geoLabel = data.dimension?.geo?.category?.label ?? {};
      for (const [code, pos] of Object.entries(geoIndex)) {
        if (pos >= 0 && pos < geoSize) geoCodeAt[pos] = code;
        const label = geoLabel[code];
        if (label) {
          const version = extractEarlierRegionVersion(label);
          if (version) geoVersionByCode.set(code, version);
        }
      }
    }
    const geoByPeriod: Array<Set<number> | undefined> | undefined =
      geoVersionByCode.size > 0 ? new Array(Math.max(1, timeSize)) : undefined;

    const seenIn = tracked.flatMap((dim) => {
      const d = dims.indexOf(dim);
      const size = sizes[d] ?? 0;
      return d < 0 ? [] : [{ dim, seen: new Uint8Array(size), size, stride: strides[d] ?? 1 }];
    });

    // Each time position's frequency, as a slot whose positions `periodsInSlot` counts.
    // Codes of no known shape share the slot keyed ''.
    const slotOf = new Map<string, number>();
    const slotAt = new Uint8Array(timeSize);
    const periodsInSlot: number[] = [];
    for (let pos = 0; pos < timeSize; pos++) {
      const code = timeCodeAt[pos];
      const frequency = (code === undefined ? undefined : periodFrequency(code)) ?? '';
      let slot = slotOf.get(frequency);
      if (slot === undefined) {
        slot = periodsInSlot.push(0) - 1;
        slotOf.set(frequency, slot);
      }
      slotAt[pos] = slot;
      periodsInSlot[slot] = (periodsInSlot[slot] ?? 0) + 1;
    }
    const slots = periodsInSlot.length;
    const unknownSlot = slotOf.get('');

    /**
     * Cells per series and slot, at `series * slots + slot`: series × slots never exceeds
     * the cube, which the decode walk already spans. Left out when no frequency spans two
     * positions, since a series then fills every period of each frequency it carries.
     */
    const cellsBySeriesSlot = periodsInSlot.some((n, slot) => n > 1 && slot !== unknownSlot)
      ? new Uint32Array((totalCells / timeSize) * slots)
      : undefined;

    let obsCount = 0;
    let missingObsCount = 0;

    const count = (key: string, missing: boolean): void => {
      const idx = Number(key);
      if (!Number.isInteger(idx) || idx < 0 || idx >= totalCells) return;
      obsCount++;
      if (missing) missingObsCount++;
      for (const { seen, size, stride } of seenIn) seen[Math.floor(idx / stride) % size] = 1;
      if (geoByPeriod) {
        const geoPos = Math.floor(idx / geoStride) % geoSize;
        const bucketIdx = timeSize === 0 ? 0 : Math.floor(idx / timeStride) % timeSize;
        let bucket = geoByPeriod[bucketIdx];
        if (!bucket) {
          bucket = new Set<number>();
          geoByPeriod[bucketIdx] = bucket;
        }
        bucket.add(geoPos);
      }
      if (timeSize === 0) return;
      const pos = Math.floor(idx / timeStride) % timeSize;
      timeSeen[pos] = 1;
      if (!cellsBySeriesSlot) return;
      const series = Math.floor(idx / (timeStride * timeSize)) * timeStride + (idx % timeStride);
      const at = series * slots + (slotAt[pos] ?? 0);
      cellsBySeriesSlot[at] = (cellsBySeriesSlot[at] ?? 0) + 1;
    };

    // A text value (PRODCOM's `:C`, `KG`) carries no number, so it counts as missing.
    for (const key in value) count(key, typeof value[key] !== 'number');
    // A cell flagged in `status` but absent from `value` decodes to a null value.
    // Track whether any matched cell's OBS_FLAG (before any `|` CONF_STATUS) carries `d`.
    let hasDefinitionDiffersFlag = false;
    for (const key in status) {
      if (!hasDefinitionDiffersFlag) {
        const idx = Number(key);
        if (Number.isInteger(idx) && idx >= 0 && idx < totalCells) {
          const raw = status[key];
          if (raw) {
            const sep = raw.indexOf(CONF_SEPARATOR);
            const flagCode = sep === -1 ? raw : raw.slice(0, sep);
            if (flagCode.includes('d')) hasDefinitionDiffersFlag = true;
          }
        }
      }
      if (!(key in value)) count(key, true);
    }

    // Every cell of a frequency lies inside its span, so a series lacks the span's periods
    // less the cells it has there.
    const { frequencies, latest } = frequencySpans(timeCodeAt, (pos) => timeSeen[pos] === 1);
    const spanInSlot = periodsInSlot.map(() => 0);
    const outsideSpans: OutsideSpan[] = [];
    for (const entry of frequencies) {
      const outside = outsideSpanOf(entry);
      if (outside) outsideSpans.push(outside);
      if (entry.kind === 'empty') continue;
      const slot = slotOf.get(entry.frequency);
      if (slot !== undefined) spanInSlot[slot] = entry.inside.length;
    }

    let absentCellCount = 0;
    let seriesWithCells = 0;
    let affectedSeries = 0;
    if (cellsBySeriesSlot) {
      for (let first = 0; first < cellsBySeriesSlot.length; first += slots) {
        let carried = false;
        let absent = 0;
        for (let slot = 0; slot < slots; slot++) {
          const cells = cellsBySeriesSlot[first + slot] ?? 0;
          if (cells === 0) continue;
          carried = true;
          if (slot !== unknownSlot) absent += (spanInSlot[slot] ?? 0) - cells;
        }
        if (carried) seriesWithCells++;
        if (absent > 0) {
          affectedSeries++;
          absentCellCount += absent;
        }
      }
    }

    const timeCodes: string[] = [];
    const unpopulatedPeriods: string[] = [];
    for (let pos = 0; pos < timeSize; pos++) {
      const code = timeCodeAt[pos];
      if (timeSeen[pos]) timeCodes.push(code ?? String(pos));
      else if (code !== undefined) unpopulatedPeriods.push(code);
    }
    const emptyCodes = new Map(
      seenIn.map(({ dim, seen }) => [
        dim,
        Object.entries(data.dimension?.[dim]?.category?.index ?? {})
          .filter(([, position]) => seen[position] === 0)
          .sort(([, a], [, b]) => a - b)
          .map(([code]) => code),
      ]),
    );
    let earlierRegionsAnalysis: EarlierRegionsAnalysis | undefined;
    if (geoByPeriod) {
      const observedByPeriod: string[][] = [];
      for (const bucket of geoByPeriod) {
        if (!bucket || bucket.size === 0) continue;
        const codes: string[] = [];
        for (const pos of bucket) {
          const code = geoCodeAt[pos];
          if (code !== undefined) codes.push(code);
        }
        if (codes.length > 0) observedByPeriod.push(codes);
      }
      earlierRegionsAnalysis = analyzeEarlierRegions(observedByPeriod, (code) =>
        geoVersionByCode.get(code),
      );
    }
    return {
      obsCount,
      missingObsCount,
      absentCellCount,
      ...(absentCellCount > 0 && {
        absentSeries: { affected: affectedSeries, total: seriesWithCells },
      }),
      ...(earlierRegionsAnalysis && { earlierRegionsAnalysis }),
      emptyCodes,
      hasDefinitionDiffersFlag,
      ...(latest && { latestWithCell: latest.code }),
      outsideSpans,
      timeCodes: timeCodes.sort(),
      unpopulatedPeriods,
    };
  }

  /**
   * Walk a JSON-stat 2.0 response's populated cells, yielding one labeled
   * observation at a time via stride-based indexing.
   *
   * Cells come out in ascending linear-index order — an order this walk sets
   * itself rather than reading from the upstream key order, so a given response
   * always yields the same rows in the same sequence. Being a generator, it
   * allocates one observation per pull and none in advance, which is what lets
   * the same walk serve both a bounded preview and an uncapped dataframe spill.
   *
   * This is the only place cell membership is decided: a cell is an observation
   * when its linear index appears in `value` or in `status`. `scanCells` counts
   * that same predicate from the other direction (over the key maps) so the
   * totals it reports describe exactly this set.
   */
  private *iterateObservations(data: JsonStatResponse): Generator<Observation> {
    if (!data.id || !data.size || !data.dimension) return;

    const dims = data.id;
    const sizes = data.size;
    const value = data.value ?? {};
    const status = data.status ?? {};
    const statusLabels = data.extension?.status?.label ?? {};

    const strides = this.computeStrides(sizes);

    // Build dimension value arrays: index position → {code, label}
    const dimValues: Array<Array<{ code: string; label: string }>> = dims.map((dim) => {
      const cat = data.dimension?.[dim]?.category;
      if (!cat?.index) return [];
      return Object.entries(cat.index)
        .sort(([, a], [, b]) => a - b)
        .map(([code]) => ({
          code,
          label: cat.label?.[code] ?? code,
        }));
    });

    const totalCells = sizes.reduce((a, b) => a * b, 1);

    for (let linearIdx = 0; linearIdx < totalCells; linearIdx++) {
      const keyStr = String(linearIdx);
      if (!(keyStr in value) && !(keyStr in status)) continue;

      const dimensions: Record<string, { code: string; label: string }> = {};
      let remaining = linearIdx;
      for (let d = 0; d < dims.length; d++) {
        const stride = strides[d] ?? 1;
        const pos = Math.floor(remaining / stride);
        remaining = remaining % stride;
        const dimName = dims[d];
        const dimArr = dimValues[d];
        const dimVal = dimArr?.[pos];
        if (dimName) {
          dimensions[dimName] = dimVal ?? { code: String(pos), label: String(pos) };
        }
      }

      const rawValue = value[keyStr] ?? null;
      const statusCode = status[keyStr];

      const obs: Observation = {
        dimensions,
        value: typeof rawValue === 'number' ? rawValue : null,
      };
      if (statusCode) {
        const { flag, confStatus } = splitStatus(statusCode, statusLabels);
        if (flag) obs.status = flag;
        if (confStatus) obs.confStatus = confStatus;
      }
      if (typeof rawValue === 'string') {
        const { confStatus, text } = decodeTextValue(rawValue);
        if (confStatus && !obs.confStatus) {
          obs.confStatus = {
            code: confStatus,
            label: CONF_STATUS_LABELS[confStatus] ?? confStatus,
          };
        }
        if (text) obs.valueText = text;
      }
      yield obs;
    }
  }

  /**
   * Take the first `limit` observations off {@link iterateObservations}.
   *
   * Bounding here keeps an oversized match from ever materializing as observation
   * objects — the walk stops the moment the cap is reached. The counts that
   * describe the whole match come from `scanCells`.
   */
  private decodeObservations(data: JsonStatResponse, limit: number): Observation[] {
    const observations: Observation[] = [];
    for (const obs of this.iterateObservations(data)) {
      observations.push(obs);
      if (observations.length >= limit) break;
    }
    return observations;
  }

  private extractAnnotation(
    data: JsonStatResponse,
    type: string,
    field: 'title' | 'date' | 'href',
  ): string | undefined {
    return data.extension?.annotation?.find((a) => a.type === type)?.[field];
  }

  /**
   * Fetch complete dataset metadata from its scoped SDMX structure and content constraint.
   *
   * Returns a copy of the cached entry carrying `code` as this caller spelled it: the
   * cache is shared across spellings, and a caller that edits the result edits its own.
   */
  async getDatasetInfo(datasetCode: string, ctx: Context): Promise<DatasetMeta> {
    ctx.log.info('Fetching dataset info', { datasetCode });
    const { meta } = await this.getSdmxMetadata(datasetCode, ctx);
    return { ...structuredClone(meta), code: datasetCode };
  }

  /**
   * The dataset's dimensions in key order, `time` excluded.
   *
   * This is the order the SDMX positional key is built from, read from the
   * dataset's structure definition. That response is a few KB however large the
   * dataset is, where an observation request — even a one-period slice — is
   * refused with HTTP 413 once the latest period alone exceeds Eurostat's
   * extraction limit (`earn_ses_annual`). Verified against live SDMX TSV headers
   * and JSON-stat `id` arrays: the header's comma-joined key field is exactly this
   * order.
   *
   * The order is cached in the dataset's {@link metadataCache} entry for
   * {@link METADATA_CACHE_TTL_MS}, and a hit sends nothing. A miss is this caller's own
   * read, never shared with a concurrent caller: its signal and `deadlineMs` reach only
   * its own request. `deadlineMs` bounds that read across every attempt and backoff, in
   * place of `EUROSTAT_REQUEST_TIMEOUT_MS`, for a caller that only wants the order if it
   * comes quickly. Only a read that settles with dimensions is cached; one that fails,
   * times out or is cancelled leaves the cache as it was. The array returned is the
   * caller's own.
   */
  async getDimensionOrder(
    datasetCode: string,
    ctx: Context,
    deadlineMs?: number,
  ): Promise<string[]> {
    const key = metadataKey(datasetCode);
    const cached = this.liveEntry(key)?.order;
    if (cached) return [...cached.value];

    const xml = await this.fetchSdmxXml('datastructure', datasetCode, ctx, ctx.signal, deadlineMs);
    const order = parseSdmx(datasetCode, () => parseSdmxDimensionOrder(xml));
    if (order.length === 0) {
      // A DS-* collection refuses an unfiltered download as too large, so none is offered there.
      throw serviceUnavailable(
        `Eurostat reported no dimensions for dataset "${datasetCode}", so a positional filter key cannot be built. ${isComextDataset(datasetCode) ? 'Re-read the dimensions with eurostat_get_dataset_info.' : 'Retry without filters to download the whole dataset.'}`,
        { reason: 'upstream_fault', datasetCode },
      );
    }
    const value = Object.freeze([...order]);
    const part: OrderPart = {
      bytes: estimateOrderBytes(value),
      expiresAt: Date.now() + METADATA_CACHE_TTL_MS,
      value,
    };
    const entry = this.liveEntry(key);
    if (entry) entry.order = part;
    else this.metadataCache.set(key, { order: part });
    this.evictToBudget();
    return order;
  }

  /**
   * Drop the dataset's cached dimension order, so the next {@link getDimensionOrder}
   * reads the structure definition again — for a caller whose request Eurostat refused
   * as built from a stale order. The dataset's cached metadata stays; a dataset with no
   * cached order is left as it is.
   */
  forgetDimensionOrder(datasetCode: string): void {
    const key = metadataKey(datasetCode);
    const order = this.metadataCache.get(key)?.order;
    if (order) this.dropPart(key, order);
  }

  /**
   * Get all valid values for a specific dimension in a dataset.
   *
   * Values come from the dataset's content constraint, not from a populated observation
   * slice. For `geo`, the requested level is applied locally (`'other'` selects codes
   * carrying no mapped NUTS level) and defaults to `country` whenever any constrained code
   * carries a mapped NUTS level; when none does and `geoLevel` is omitted, all constrained
   * codes are returned with `geoLevel` absent. `listedValues` is the list the default does
   * not narrow: every geo level when none was requested, each code carrying its mapped NUTS
   * level (or `null` when unmapped).
   */
  async getDimensionValues(
    datasetCode: string,
    dimension: string,
    geoLevel: DimensionGeoLevel | undefined,
    ctx: Context,
    levels?: readonly string[],
  ): Promise<DimensionValuesResult> {
    const requestedLevels = normalizeLevels(levels);
    ctx.log.info('Fetching dimension values', {
      datasetCode,
      dimension,
      geoLevel,
      ...(requestedLevels && { levels: requestedLevels }),
    });

    const metadata = await this.getSdmxMetadata(datasetCode, ctx);
    const dimensions = metadata.meta.dimensions;
    const folded = dimension.toLowerCase();
    const dimDef =
      dimensions.find(({ code }) => code === dimension) ??
      dimensions.find(({ code }) => code.toLowerCase() === folded) ??
      (folded === 'time_period' ? dimensions.find(({ code }) => code === 'time') : undefined);
    const canonicalDimension = dimDef?.code;
    const values =
      canonicalDimension === undefined ? undefined : metadata.valuesByDimension[canonicalDimension];
    if (!dimDef || !values) {
      throw notFound(
        `Dimension "${dimension}" not found in dataset "${datasetCode}". Valid dimensions: ${dimensions.map(({ code }) => code).join(', ')}.`,
        { reason: 'not_found', datasetCode, dimension },
      );
    }
    dimension = dimDef.code;

    if (geoLevel && dimension !== 'geo') {
      throw validationError(
        `"geo_level" filters the NUTS hierarchy of the "geo" dimension and has no effect on "${dimension}". Omit geo_level, or set dimension to "geo".`,
        { reason: 'conflicting_params', dimension, geoLevel },
      );
    }

    if (requestedLevels && dimension === 'geo') {
      throw validationError(
        `"level" filters non-geo classification levels and cannot be used with "geo". Use geo_level instead.`,
        { reason: 'conflicting_params', dimension, level: requestedLevels },
      );
    }

    if (dimension === 'geo') {
      const geoLevelOf = (code: string): GeoLevel | undefined =>
        Object.hasOwn(metadata.geoLevelsByCode, code) ? metadata.geoLevelsByCode[code] : undefined;
      const presentGeoLevels = new Set<string>(
        values.map(({ code }) => geoLevelOf(code) ?? 'other'),
      );
      const availableGeoLevels = DIMENSION_GEO_LEVEL_VALUES.filter((l) => presentGeoLevels.has(l));
      const hasAnyGeoLevel = values.some(({ code }) => geoLevelOf(code) !== undefined);
      if (!geoLevel && !hasAnyGeoLevel) {
        // A fresh array either way: the cached list is frozen and shared across calls.
        return {
          availableGeoLevels,
          dimensionCode: dimension,
          dimensionLabel: dimDef.label,
          values: [...values],
          totalCount: values.length,
          listedValues: values.map(({ code, label }) => ({ code, label, level: null })),
        };
      }

      // A fresh array either way: the cached list is frozen and shared across calls.
      const effectiveGeoLevel: DimensionGeoLevel = geoLevel ?? 'country';
      const filteredValues = values.filter(({ code }) =>
        effectiveGeoLevel === 'other'
          ? geoLevelOf(code) === undefined
          : geoLevelOf(code) === effectiveGeoLevel,
      );
      /**
       * Only an explicit level that lists nothing fails here. An empty `country` default
       * comes back as an empty page beside every level, which a caller can still stage;
       * one with nothing to stage fails it with {@link geoLevelMiss}.
       */
      if (geoLevel && filteredValues.length === 0) {
        // Read from the constrained `values`: the dataset's codelist can hold codes it has no data for.
        throw geoLevelMiss(
          datasetCode,
          geoLevel,
          values.map(({ code }) => geoLevelOf(code)),
        );
      }

      const listedValues: ListedValue[] = (geoLevel ? filteredValues : values).map(
        ({ code, label }) => ({
          code,
          label,
          level: geoLevelOf(code) ?? null,
        }),
      );
      return {
        availableGeoLevels,
        dimensionCode: dimension,
        dimensionLabel: dimDef.label,
        geoLevel: effectiveGeoLevel,
        values: filteredValues,
        totalCount: filteredValues.length,
        listedValues,
      };
    }

    const distinctLevels = new Set<string>();
    for (const value of values) {
      if (value.level !== undefined) distinctLevels.add(value.level);
    }
    const availableLevels = sortLevels(distinctLevels);
    const hasLevels = availableLevels.length > 0;

    if (requestedLevels && !hasLevels) {
      throw validationError(
        `Dimension "${dimension}" of dataset "${datasetCode}" carries no LEVEL annotations, so "level" cannot filter it.`,
        { reason: 'no_levels', datasetCode, dimension, level: requestedLevels },
      );
    }

    let resultValues: DimensionValue[];
    let unmatchedLevels: string[] | undefined;
    if (requestedLevels) {
      const availableFolded = new Set(availableLevels.map((l) => l.toLowerCase()));
      const requestedFolded = new Set(requestedLevels.map((l) => l.toLowerCase()));
      const missed = requestedLevels.filter((l) => !availableFolded.has(l.toLowerCase()));
      resultValues = values.filter(
        (v) => v.level !== undefined && requestedFolded.has(v.level.toLowerCase()),
      );
      if (resultValues.length === 0) {
        throw notFound(
          `Dataset "${datasetCode}" has no "${dimension}" values at level ${requestedLevels.map((l) => `"${l}"`).join(', ')}. Available levels: ${availableLevels.join(', ')}.`,
          {
            reason: 'no_results',
            datasetCode,
            dimension,
            level: requestedLevels,
            availableLevels,
          },
        );
      }
      if (missed.length > 0) unmatchedLevels = missed;
    } else {
      // A fresh array either way: the cached list is frozen and shared across calls.
      resultValues = [...values];
    }

    const listedValues: ListedValue[] = hasLevels
      ? resultValues.map(({ code, label, level }) => ({
          code,
          label,
          level: level ?? null,
        }))
      : resultValues;
    return {
      dimensionCode: dimension,
      dimensionLabel: dimDef.label,
      values: resultValues,
      totalCount: resultValues.length,
      listedValues,
      ...(hasLevels && { hasLevels: true, availableLevels }),
      ...(unmatchedLevels && { unmatchedLevels }),
    };
  }

  /**
   * Query dataset observations with dimension filters.
   *
   * Returns the requested observation preview alongside `rows()`, a lazy
   * generator over the whole match. Both read the same response body — already
   * in memory before decoding starts — so reaching rows outside the preview
   * costs no additional upstream request.
   */
  async queryDataset(
    datasetCode: string,
    filters: Record<string, string[]>,
    geoLevel: GeoLevel | undefined,
    sinceP: string | undefined,
    untilP: string | undefined,
    lastN: number | undefined,
    lang: string,
    previewLimit: number,
    ctx: Context,
  ): Promise<QueryExecution> {
    // Blank values and zero-length arrays place no restriction on the request. Drop them once,
    // up front, so the checks below, the request URL, the log line, and the applied filters
    // echoed back to the caller all describe the same query.
    const appliedFilters = normalizeFilters(filters);

    ctx.log.info('Querying dataset', {
      datasetCode,
      filters: appliedFilters,
      geoLevel,
      sinceP,
      untilP,
      lastN,
    });

    // Eurostat reads filter keys in any case, so every check below matches them that way.
    const controlKeys = Object.keys(appliedFilters).filter((key) =>
      CONTROL_INPUTS.has(key.toLowerCase()),
    );
    if (controlKeys.length > 0) {
      const one = controlKeys.length === 1;
      const named = controlKeys.map((key) => `"${key}"`).join(', ');
      const inputs = controlKeys.flatMap((key) => {
        const input = CONTROL_INPUTS.get(key.toLowerCase());
        return input ? [one ? input : `${input} for "${key}"`] : [];
      });
      throw validationError(
        `Filter key${one ? '' : 's'} ${named} name${one ? 's' : ''} a Statistics API control, not a dimension of "${datasetCode}".`,
        {
          reason: 'invalid_dimension',
          controlKeys,
          recovery: {
            hint:
              inputs.length > 0
                ? `Remove ${named} from filters and set ${inputs.join(', ')} instead.`
                : `Remove ${named} from filters; the response format is fixed.`,
          },
        },
      );
    }

    // Validate mutually exclusive params.
    if (geoLevel && Object.keys(appliedFilters).some((key) => key.toLowerCase() === 'geo')) {
      throw validationError(
        `"geo" filter and "geo_level" cannot be used together. Use one or the other: "geo" for specific country/region codes, "geo_level" for filtering by NUTS hierarchy level.`,
        {
          reason: 'conflicting_params',
          recovery: { hint: 'Use filters.geo or geo_level, not both.' },
        },
      );
    }
    if (lastN && (sinceP || untilP)) {
      throw validationError(
        `"since_period"/"until_period" and "last_n_periods" are mutually exclusive — use one or the other.`,
        {
          reason: 'conflicting_params',
          recovery: { hint: 'Use since_period/until_period or last_n_periods, not both.' },
        },
      );
    }
    const periodInputs = [
      ...(sinceP ? ['since_period'] : []),
      ...(untilP ? ['until_period'] : []),
      ...(lastN ? ['last_n_periods'] : []),
    ];
    const timeKey = Object.keys(appliedFilters).find((key) =>
      TIME_DIMENSION_KEYS.has(key.toLowerCase()),
    );
    if (timeKey && periodInputs.length > 0) {
      const inputs = periodInputs.join('/');
      throw validationError(
        `filters.${timeKey} and ${inputs} both select periods, and Eurostat accepts only one time selection per request.`,
        {
          reason: 'conflicting_params',
          recovery: { hint: `Use filters.${timeKey} or ${inputs}, not both.` },
        },
      );
    }

    const params: Record<string, string | string[]> = { lang };

    // Apply dimension filters
    for (const [dim, values] of Object.entries(appliedFilters)) {
      params[dim] = values;
    }
    if (geoLevel) params.geoLevel = geoLevel;
    const range = { since_period: sinceP, until_period: untilP };
    const oneDay = oneDayRange(range);
    // Eurostat ignores a range of one day and answers with the whole series. `time` selects
    // that day or nothing, and takes a calendar date only: `2022-D166` selects nothing.
    if (oneDay) {
      params.time = oneDay.date;
    } else {
      if (sinceP && !lastN) params.sinceTimePeriod = sinceP;
      if (untilP && !lastN) params.untilTimePeriod = untilP;
    }
    if (lastN) params.lastTimePeriod = String(lastN);

    const url = this.buildUrl(datasetCode, params);
    const data = await this.fetchJson(url, datasetCode, ctx);

    // Totals describe the whole match and are counted from the response's cell keys, so the
    // decode cap below cannot shrink them.
    const {
      obsCount,
      missingObsCount,
      absentCellCount,
      absentSeries,
      earlierRegionsAnalysis,
      emptyCodes,
      hasDefinitionDiffersFlag,
      latestWithCell,
      outsideSpans,
      timeCodes,
      unpopulatedPeriods,
    } = this.scanCells(data, selectedDimensions(appliedFilters, geoLevel, data));

    const oldest = this.extractAnnotation(data, 'OBS_PERIOD_OVERALL_OLDEST', 'title');
    const latest = this.extractAnnotation(data, 'OBS_PERIOD_OVERALL_LATEST', 'title');
    const coverage = { ...(oldest && { oldest }), ...(latest && { latest }) };
    const lastUpdated =
      this.extractAnnotation(data, 'UPDATE_DATA', 'date')?.trim() ||
      data.updated?.trim() ||
      undefined;
    const replacedBy =
      lang.toUpperCase() === 'EN' && data.extension?.description
        ? extractReplacementDataset(normalizeDescriptionHtml(data.extension.description))
        : undefined;

    // Emptiness is the cell count reaching zero — the same count reported below and the same
    // membership the decoder walks. Reading `value` alone instead would reject a slice whose
    // every cell is confidential: JSON-stat carries such a cell in `status` with no `value`
    // entry, so the whole slice arrives as `"value": {}` while still being data the decoder
    // yields. Deriving both the guard and the reported total from one count is what keeps a
    // rejected query and a returned one from disagreeing about what an observation is.
    //
    // The empty reply still says which filter values matched nothing and which periods it
    // selected, so that diagnosis rides the error for the tool to explain.
    if (obsCount === 0) {
      throw notFound(
        `Query returned no observations for dataset "${datasetCode}". The dimension filter combination may not exist in the data, or the period range may fall outside the dataset's coverage. Verify dimension values with eurostat_get_dimension_values first.`,
        {
          reason: 'no_results',
          datasetCode,
          filters: appliedFilters,
          ...diagnoseEmptyMatch(data, appliedFilters, range, coverage),
          ...(replacedBy && { replacedBy }),
        },
      );
    }
    const unmatchedValues = findUnmatchedValues(appliedFilters, data);
    const emptyValues = findEmptyValues(appliedFilters, geoLevel, data, emptyCodes);

    const observations = this.decodeObservations(data, Math.min(previewLimit, OBS_CAP));

    // Compute timeRange from the actual time dimension values in the response.
    // Fall back to dataset-wide annotations only when no time dimension is present, and omit
    // a bound neither source reports — an unknown period is not an empty one.
    const start = timeCodes[0] ?? oldest;
    const end = timeCodes.at(-1) ?? latest;
    const timeRange = { ...(start && { start }), ...(end && { end }) };

    const dimensionsUsed = data.id ?? [];
    const cuts = periodCuts(range, replyFrequencies(data), coverage);

    return {
      datasetCode,
      datasetLabel: data.label ?? datasetCode,
      dimensionsUsed,
      observations,
      obsCount,
      timeRange,
      missingObsCount,
      ...(lastUpdated && { lastUpdated }),
      absentCellCount,
      ...(absentSeries && { absentSeries }),
      appliedFilters,
      ...(unmatchedValues && { unmatchedValues }),
      ...(emptyValues && { emptyValues }),
      ...(earlierRegionsAnalysis && {
        earlierRegions: earlierRegionsAnalysis.earlierRegions,
        ...(earlierRegionsAnalysis.overlappingCodes.length > 0 && {
          overlappingEarlierRegions: earlierRegionsAnalysis.overlappingCodes,
        }),
      }),
      ...(hasDefinitionDiffersFlag && { hasDefinitionDiffersFlag: true }),
      ...(lastN && unpopulatedPeriods.length > 0 && { unpopulatedPeriods }),
      ...(outsideSpans.length > 0 && { outsideSpans, ...(latestWithCell && { latestWithCell }) }),
      ...(cuts.length > 0 && { periodCuts: cuts }),
      ...(replacedBy && { replacedBy }),
      rows: () => this.iterateRows(data, dimensionsUsed, isComextDataset(datasetCode)),
    };
  }

  /** {@link iterateObservations}, flattened to dataframe rows one at a time. */
  private *iterateRows(
    data: JsonStatResponse,
    dimensionsUsed: string[],
    valueText: boolean,
  ): Generator<ObservationRow> {
    for (const obs of this.iterateObservations(data)) {
      yield toObservationRow(obs, dimensionsUsed, valueText);
    }
  }
}

/**
 * Decompress a gzip byte array into UTF-8 text via the Web-standard `DecompressionStream`.
 * Eurostat returns `?compressed=true` codelists as raw gzip without a `Content-Encoding` header.
 */
async function gunzipToString(bytes: Uint8Array): Promise<string> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  const reader = source
    .pipeThrough(
      new DecompressionStream('gzip') as unknown as {
        readable: ReadableStream<Uint8Array>;
        writable: WritableStream<Uint8Array>;
      },
    )
    .getReader();
  const decoder = new TextDecoder('utf-8');
  const chunks: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(decoder.decode(value, { stream: true }));
    }
    const tail = decoder.decode();
    if (tail) chunks.push(tail);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return chunks.join('');
}

/**
 * Flatten one observation into a dataframe row.
 *
 * The inverse of the nested shape `Observation` carries: each dimension
 * contributes `<dim>` (code) and `<dim>_label`, the observation flag contributes
 * `obs_flag` / `obs_flag_label`, and the confidentiality status contributes
 * `conf_status` / `conf_status_label`. Anything the observation does not carry —
 * a dimension, either flag — yields `null` in its columns rather than an absent
 * key, so every row has the same column set the table is declared with.
 *
 * `valueText` adds the `obs_value_text` column, which a `DS-*` table declares (see
 * {@link observationRowSchema}).
 */
export function toObservationRow(
  obs: Observation,
  dimensionsUsed: string[],
  valueText = false,
): ObservationRow {
  const row: ObservationRow = {};
  for (const dim of dimensionsUsed) {
    const cell = obs.dimensions[dim];
    row[dim] = cell?.code ?? null;
    row[`${dim}_label`] = cell?.label ?? null;
  }
  row[OBS_VALUE_COLUMN] = obs.value;
  if (valueText) row[OBS_VALUE_TEXT_COLUMN] = obs.valueText ?? null;
  row[OBS_FLAG_COLUMN] = obs.status?.code ?? null;
  row[OBS_FLAG_LABEL_COLUMN] = obs.status?.label ?? null;
  row[CONF_STATUS_COLUMN] = obs.confStatus?.code ?? null;
  row[CONF_STATUS_LABEL_COLUMN] = obs.confStatus?.label ?? null;
  return row;
}

/**
 * Explicit canvas column schema for {@link toObservationRow}'s output.
 *
 * Declared rather than sniffed. Inference reads only the leading rows, which is
 * enough to get the measure column wrong twice over: an all-integer prefix types
 * it `BIGINT`, which the canvas then serializes as a string, and an all-missing
 * prefix types it from nulls alone. Every column is nullable — a dimension can
 * be absent from a cell, and a status flag usually is.
 *
 * Names and order mirror {@link toObservationRow}. Nothing in the type system
 * ties a row's keys to a schema's names, so the service tests assert the two
 * against each other instead.
 *
 * `valueText` declares `obs_value_text` after `obs_value`. The query tool sets it for a
 * `DS-*` dataset, whose PRODCOM indicators publish units and flags as text.
 */
export function observationRowSchema(dimensionsUsed: string[], valueText = false): ColumnSchema[] {
  return [
    ...dimensionsUsed.flatMap((dim): ColumnSchema[] => [
      { name: dim, type: 'VARCHAR', nullable: true },
      { name: `${dim}_label`, type: 'VARCHAR', nullable: true },
    ]),
    { name: OBS_VALUE_COLUMN, type: 'DOUBLE', nullable: true },
    ...(valueText
      ? [{ name: OBS_VALUE_TEXT_COLUMN, type: 'VARCHAR', nullable: true } satisfies ColumnSchema]
      : []),
    { name: OBS_FLAG_COLUMN, type: 'VARCHAR', nullable: true },
    { name: OBS_FLAG_LABEL_COLUMN, type: 'VARCHAR', nullable: true },
    { name: CONF_STATUS_COLUMN, type: 'VARCHAR', nullable: true },
    { name: CONF_STATUS_LABEL_COLUMN, type: 'VARCHAR', nullable: true },
  ];
}

/**
 * Trim, drop blank entries, and deduplicate a caller's `level` array case-insensitively,
 * preserving first-seen trimmed spelling. Returns `undefined` when nothing remains.
 */
export function normalizeLevels(levels: readonly string[] | undefined): string[] | undefined {
  if (!levels || levels.length === 0) return undefined;
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of levels) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const folded = trimmed.toLowerCase();
    if (seen.has(folded)) continue;
    seen.add(folded);
    normalized.push(trimmed);
  }
  return normalized.length > 0 ? normalized : undefined;
}

function levelSortRank(level: string): [number, number] {
  const upper = level.toUpperCase();
  if (upper === 'AGG') return [0, 0];
  if (/^\d+$/.test(level)) return [1, Number(level)];
  if (upper === 'OTH') return [2, 0];
  return [3, 0];
}

/** Sort SDMX classification `LEVEL` tokens canonically: `AGG`, numeric ascending, `OTH`, then lexicographic. */
function sortLevels(levels: Iterable<string>): string[] {
  return [...levels].sort((left, right) => {
    const [leftGroup, leftNum] = levelSortRank(left);
    const [rightGroup, rightNum] = levelSortRank(right);
    if (leftGroup !== rightGroup) return leftGroup - rightGroup;
    if (leftNum !== rightNum) return leftNum - rightNum;
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

/**
 * The `no_results` of a `geo` level that lists no value of `datasetCode`. Its message
 * and `availableGeoLevels` name the levels the dataset does list, in
 * `DIMENSION_GEO_LEVEL_VALUES` order (including `'other'` whenever any constrained code
 * carries no mapped NUTS level), from the level of each `geo` code it lists.
 * `getDimensionValues` throws it for an explicit level; for the omitted `country` default
 * it returns an empty page, and a caller with nothing to stage fails it from that
 * result's `listedValues`.
 */
export function geoLevelMiss(
  datasetCode: string,
  level: DimensionGeoLevel,
  listedLevels: readonly (string | null | undefined)[],
): McpError {
  const listed = new Set<string>(listedLevels.map((value) => (value == null ? 'other' : value)));
  const availableGeoLevels = DIMENSION_GEO_LEVEL_VALUES.filter((l) => listed.has(l));
  const detail =
    availableGeoLevels.length === 0
      ? 'It lists no "geo" values.'
      : availableGeoLevels.length === 1 && availableGeoLevels[0] === 'other'
        ? 'None of its "geo" codes carries a NUTS level.'
        : `It lists "geo" values at: ${availableGeoLevels.join(', ')}.`;
  return notFound(
    `Dataset "${datasetCode}" has no "geo" values at the "${level}" level. ${detail}`,
    { reason: 'no_results', datasetCode, dimension: 'geo', geoLevel: level, availableGeoLevels },
  );
}

// --- Init/accessor pattern ---

let _service: EurostatDataService | undefined;

export function initEurostatDataService(config: AppConfig, storage: StorageService): void {
  _service = new EurostatDataService(config, storage);
}

export function getEurostatDataService(): EurostatDataService {
  if (!_service) {
    throw new Error(
      'EurostatDataService not initialized — call initEurostatDataService() in setup()',
    );
  }
  return _service;
}
