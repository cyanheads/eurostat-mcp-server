/**
 * @fileoverview Unit tests for EurostatDataService pure logic (JSON-stat decoding,
 * error classification, metadata extraction, query param building).
 * @module tests/services/eurostat-data-service.test
 */

import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as serverConfig from '@/config/server-config.js';
import { EurostatBulkService, parseCell } from '@/services/eurostat-bulk/eurostat-bulk-service.js';
import {
  EurostatDataService,
  findUnmatchedValues,
  getEurostatDataService,
  initEurostatDataService,
  observationRowSchema,
  splitStatus,
  toObservationRow,
} from '@/services/eurostat-data/eurostat-data-service.js';
import type { SdmxDatasetMetadata } from '@/services/eurostat-data/sdmx-metadata.js';
import {
  DIMENSION_GEO_LEVEL_VALUES,
  GEO_LEVEL_VALUES,
  type GeoLevel,
  type JsonStatResponse,
  OBS_CAP,
  type Observation,
  type ObservationRow,
} from '@/services/eurostat-data/types.js';
import {
  LEVELED_CONSTRAINT_XML,
  LEVELED_DATAFLOW_XML,
} from '../fixtures/dimension-values/classification-levels.js';
import {
  CONSTRAINT_WITH_UNMAPPED_LEVELS_XML,
  DATAFLOW_WITH_UNMAPPED_LEVELS_XML,
  UNMAPPED_GEO_CODES,
} from '../fixtures/dimension-values/geo-unmapped-levels.js';
import {
  EARN_SES_ANNUAL_DIMENSIONS,
  SDMX_CONSTRAINT_WITHOUT_COUNTRIES_XML,
  SDMX_CONSTRAINT_XML,
  SDMX_DATAFLOW_XML,
  sdmxDataStructureXml,
} from '../fixtures/eurostat-sdmx-metadata.js';

/** Minimal mock AppConfig and StorageService — service ignores both */
const mockConfig = {} as never;
const mockStorage = {} as never;

/** Build a tiny but valid 2-dim (geo × time) JSON-stat response for decoding tests. */
function buildJsonStat(
  geos: Array<{ code: string; label: string }>,
  times: Array<{ code: string; label: string }>,
  values: Record<number, number | null>,
  status?: Record<string, string>,
  statusLabels?: Record<string, string>,
): JsonStatResponse {
  const geoIndex: Record<string, number> = {};
  const geoLabel: Record<string, string> = {};
  geos.forEach(({ code, label }, i) => {
    geoIndex[code] = i;
    geoLabel[code] = label;
  });

  const timeIndex: Record<string, number> = {};
  const timeLabel: Record<string, string> = {};
  times.forEach(({ code, label }, i) => {
    timeIndex[code] = i;
    timeLabel[code] = label;
  });

  const valMap: Record<string, number | null> = {};
  for (const [k, v] of Object.entries(values)) {
    valMap[String(k)] = v;
  }

  const resp: JsonStatResponse = {
    id: ['geo', 'time'],
    size: [geos.length, times.length],
    dimension: {
      geo: { label: 'Geography', category: { index: geoIndex, label: geoLabel } },
      time: { label: 'Time', category: { index: timeIndex, label: timeLabel } },
    },
    value: valMap,
    label: 'Test Dataset',
  };
  if (status) resp.status = status;
  if (statusLabels) {
    resp.extension = { status: { label: statusLabels } };
  }
  return resp;
}

// ---------------------------------------------------------------------------
// decodeObservations (via private method — tested through public API shape)
// ---------------------------------------------------------------------------

describe('EurostatDataService — decodeObservations', () => {
  let svc: EurostatDataService;

  beforeEach(() => {
    svc = new EurostatDataService(mockConfig, mockStorage);
  });

  it('decodes a 2-dim response with two observations', () => {
    const data = buildJsonStat(
      [{ code: 'DE', label: 'Germany' }],
      [
        { code: '2023', label: '2023' },
        { code: '2024', label: '2024' },
      ],
      { 0: 3_867_000, 1: 4_000_000 },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const obs = (svc as any).decodeObservations(data, OBS_CAP);
    expect(obs).toHaveLength(2);
    expect(obs[0].dimensions.geo.code).toBe('DE');
    expect(obs[0].dimensions.time.code).toBe('2023');
    expect(obs[0].value).toBe(3_867_000);
    expect(obs[1].dimensions.time.code).toBe('2024');
    expect(obs[1].value).toBe(4_000_000);
  });

  it('treats null values as missing observations', () => {
    const data = buildJsonStat(
      [{ code: 'IT', label: 'Italy' }],
      [{ code: '2023', label: '2023' }],
      { 0: null },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const obs = (svc as any).decodeObservations(data, OBS_CAP);
    expect(obs[0].value).toBeNull();
  });

  it('attaches status codes with labels when present', () => {
    const data = buildJsonStat(
      [{ code: 'FR', label: 'France' }],
      [{ code: '2023', label: '2023' }],
      { 0: 2_785_000 },
      { '0': 'p' },
      { p: 'provisional' },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const obs = (svc as any).decodeObservations(data, OBS_CAP);
    expect(obs[0].status?.code).toBe('p');
    expect(obs[0].status?.label).toBe('provisional');
  });

  it('falls back to status code as label when no label mapping exists', () => {
    const data = buildJsonStat(
      [{ code: 'FR', label: 'France' }],
      [{ code: '2023', label: '2023' }],
      { 0: 100 },
      { '0': 'x' },
      // no statusLabels entry for 'x'
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const obs = (svc as any).decodeObservations(data, OBS_CAP);
    expect(obs[0].status?.code).toBe('x');
    expect(obs[0].status?.label).toBe('x'); // label falls back to code
  });

  it('skips cells not present in value or status maps', () => {
    const data = buildJsonStat(
      [
        { code: 'DE', label: 'Germany' },
        { code: 'FR', label: 'France' },
      ],
      [{ code: '2023', label: '2023' }],
      // only index 0 present, index 1 (FR/2023) omitted
      { 0: 500 },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const obs = (svc as any).decodeObservations(data, OBS_CAP);
    expect(obs).toHaveLength(1);
    expect(obs[0].dimensions.geo.code).toBe('DE');
  });

  it('returns empty array when data has no id/size/dimension', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const obs = (svc as any).decodeObservations({}, OBS_CAP);
    expect(obs).toHaveLength(0);
  });

  it('splits a confidentiality marker out of the status instead of leaving it in the flag (#35)', () => {
    // Live `sts_inpr_m` shape: JSON-stat has no CONF_STATUS field and folds the code into
    // the observation status behind a `|`. `|C` is not an OBS_FLAG — the published codelist
    // has 42 codes and none starts with a pipe.
    const data = buildJsonStat(
      [{ code: 'IE', label: 'Ireland' }],
      [{ code: '2023-01', label: '2023-01' }],
      {},
      { '0': '|C' },
      { '|C': '|confidential' },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const obs = (svc as any).decodeObservations(data, OBS_CAP);
    expect(obs[0].status).toBeUndefined();
    expect(obs[0].confStatus).toEqual({ code: 'C', label: 'confidential' });
    expect(obs[0].value).toBeNull();
  });

  it('carries an observation flag and a confidentiality marker side by side (#35)', () => {
    const data = buildJsonStat(
      [{ code: 'IE', label: 'Ireland' }],
      [{ code: '2023-01', label: '2023-01' }],
      { 0: 88.1 },
      { '0': 'p|C' },
      { 'p|C': 'provisional|confidential' },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const obs = (svc as any).decodeObservations(data, OBS_CAP);
    expect(obs[0].status).toEqual({ code: 'p', label: 'provisional' });
    expect(obs[0].confStatus).toEqual({ code: 'C', label: 'confidential' });
  });

  it('leaves both markers absent for an unflagged observation (#35)', () => {
    const data = buildJsonStat(
      [{ code: 'DE', label: 'Germany' }],
      [{ code: '2023', label: '2023' }],
      { 0: 4_000_000 },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const obs = (svc as any).decodeObservations(data, OBS_CAP);
    expect(obs[0]).not.toHaveProperty('status');
    expect(obs[0]).not.toHaveProperty('confStatus');
  });

  it('stops at the limit instead of building every cell first (#27)', () => {
    const data = buildJsonStat(
      [{ code: 'DE', label: 'Germany' }],
      Array.from({ length: 10 }, (_, i) => ({ code: String(2000 + i), label: String(2000 + i) })),
      Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i, i * 100])),
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const obs = (svc as any).decodeObservations(data, 3);
    expect(obs).toHaveLength(3);
    // The kept rows are the lowest linear indexes — an order the decoder walks itself, so
    // the same response always yields the same rows regardless of upstream key order.
    expect(
      obs.map((o: { dimensions: { time: { code: string } } }) => o.dimensions.time.code),
    ).toEqual(['2000', '2001', '2002']);
  });
});

// ---------------------------------------------------------------------------
// splitStatus — OBS_FLAG vs CONF_STATUS (#35)
// ---------------------------------------------------------------------------

describe('splitStatus', () => {
  it('reads a bare status as an observation flag and nothing else', () => {
    expect(splitStatus('p', { p: 'provisional' })).toEqual({
      flag: { code: 'p', label: 'provisional' },
    });
  });

  it('reads a pipe-prefixed status as a confidentiality code and nothing else', () => {
    expect(splitStatus('|C', { '|C': '|confidential' })).toEqual({
      confStatus: { code: 'C', label: 'confidential' },
    });
  });

  it('splits a status carrying both halves', () => {
    expect(splitStatus('p|C', { 'p|C': 'provisional|confidential' })).toEqual({
      flag: { code: 'p', label: 'provisional' },
      confStatus: { code: 'C', label: 'confidential' },
    });
  });

  it('keeps the localized label Eurostat sends for the observation flag', () => {
    // Under lang=DE Eurostat translates the OBS_FLAG half and leaves the other in English.
    expect(splitStatus('p|C', { 'p|C': 'vorläufig|confidential' })).toEqual({
      flag: { code: 'p', label: 'vorläufig' },
      confStatus: { code: 'C', label: 'confidential' },
    });
  });

  it('falls back to the published codelists when the response labels neither half', () => {
    expect(splitStatus('p|C', {})).toEqual({
      flag: { code: 'p', label: 'provisional' },
      confStatus: { code: 'C', label: 'confidential' },
    });
    expect(splitStatus('|N', {})).toEqual({
      confStatus: { code: 'N', label: 'not for publication' },
    });
  });

  it('falls back to the bare code for a half neither the response nor the codelist knows', () => {
    expect(splitStatus('zz|Q', {})).toEqual({
      flag: { code: 'zz', label: 'zz' },
      confStatus: { code: 'Q', label: 'Q' },
    });
  });

  it('yields neither half for an empty status', () => {
    expect(splitStatus('', {})).toEqual({});
  });
});

describe('query and bulk stagers agree on a confidential observation (#35)', () => {
  /**
   * `sts_inpr_m` IE 2023-01 reaches the two services in different wire formats — `: @C` in
   * SDMX TSV, status `|C` labelled `|confidential` in JSON-stat — and SDMX-CSV renders the
   * same observation as `,,C` across `OBS_VALUE,OBS_FLAG,CONF_STATUS`. Both stagers are
   * asserted against those literal expectations rather than against each other, so this
   * fails if either drifts.
   */
  it('writes the same measure columns for the same cell', () => {
    const svc = new EurostatDataService(mockConfig, mockStorage);
    const data = buildJsonStat(
      [{ code: 'IE', label: 'Ireland' }],
      [{ code: '2023-01', label: '2023-01' }],
      {},
      { '0': '|C' },
      { '|C': '|confidential' },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const [obs] = (svc as any).decodeObservations(data, OBS_CAP);
    const queryRow = toObservationRow(obs, ['geo', 'time']);
    expect(queryRow).toMatchObject({
      obs_value: null,
      obs_flag: null,
      obs_flag_label: null,
      conf_status: 'C',
      conf_status_label: 'confidential',
    });

    const cell = parseCell(': @C');
    expect(cell).toEqual({ value: null, flag: null, conf: 'C' });
  });
});

// ---------------------------------------------------------------------------
// scanCells — totals counted without decoding (#27)
// ---------------------------------------------------------------------------

describe('EurostatDataService — scanCells', () => {
  let svc: EurostatDataService;

  beforeEach(() => {
    svc = new EurostatDataService(mockConfig, mockStorage);
  });

  it('counts every populated cell, including status-only ones, and the periods they span', () => {
    const data = buildJsonStat(
      [
        { code: 'DE', label: 'Germany' },
        { code: 'FR', label: 'France' },
      ],
      [
        { code: '2022', label: '2022' },
        { code: '2023', label: '2023' },
        { code: '2024', label: '2024' },
      ],
      // DE: 2022 present, 2023 null, 2024 absent. FR: 2023 present.
      { 0: 10, 1: null, 4: 20 },
      // FR/2024 carries a status flag but no value — decodable, and missing.
      { '5': 'n' },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const scan = (svc as any).scanCells(data);
    expect(scan.obsCount).toBe(4);
    expect(scan.missingObsCount).toBe(2);
    expect(scan.timeCodes).toEqual(['2022', '2023', '2024']);
  });

  it('agrees with an uncapped decode over the same response', () => {
    const data = buildJsonStat(
      [
        { code: 'DE', label: 'Germany' },
        { code: 'FR', label: 'France' },
      ],
      [
        { code: '2023', label: '2023' },
        { code: '2024', label: '2024' },
      ],
      { 0: 1, 1: null, 3: 4 },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const scan = (svc as any).scanCells(data);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const obs = (svc as any).decodeObservations(data, Number.POSITIVE_INFINITY);
    expect(scan.obsCount).toBe(obs.length);
    expect(scan.missingObsCount).toBe(
      obs.filter((o: { value: number | null }) => o.value === null).length,
    );
  });
});

// ---------------------------------------------------------------------------
// checkResponseErrors
// ---------------------------------------------------------------------------

describe('EurostatDataService — checkResponseErrors', () => {
  let svc: EurostatDataService;

  beforeEach(() => {
    svc = new EurostatDataService(mockConfig, mockStorage);
  });

  /** The error `checkResponseErrors` throws for `data`; fails the test when it throws nothing. */
  const thrownFor = (data: JsonStatResponse): McpError => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (svc as any).checkResponseErrors(data, 'https://example.com');
    } catch (err) {
      return err as McpError;
    }
    return expect.unreachable('expected checkResponseErrors to throw');
  };

  /**
   * Eurostat sends both refusals as status 413 with id 413; only the label tells them
   * apart. Labels verbatim from live HTTP-413 replies (2026-11-15).
   */
  describe('a 413 refusal, split on its label (#106)', () => {
    const ASYNC =
      'ASYNCHRONOUS_RESPONSE. Your request will be treated asynchronously. Please try again later.';
    const TOO_BIG =
      'EXTRACTION_TOO_BIG: The requested extraction is too big, estimated 5821200 rows, max authorised is 5000000, please change your filters to reduce the extraction size';
    const channels: Array<[string, (label: string) => JsonStatResponse]> = [
      ['an HTTP-413 error array', (label) => ({ error: [{ status: 413, id: 413, label }] })],
      ['an HTTP-200 warning', (label) => ({ warning: { status: 413, label } })],
    ];

    for (const [channel, reply] of channels) {
      it(`${channel} labelled ASYNCHRONOUS_RESPONSE is a retryable async_response`, () => {
        const err = thrownFor(reply(ASYNC));
        expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(err.message).toBe(
          'Eurostat is preparing the extraction for this query in the background and has not served it yet (ASYNCHRONOUS_RESPONSE. Your request will be treated asynchronously. Please try again later.).',
        );
        expect(err.data).toEqual({
          reason: 'async_response',
          url: 'https://example.com',
          retryable: true,
        });
      });

      it.each([
        ['EXTRACTION_TOO_BIG', TOO_BIG],
        ['a label this server does not know', 'Too large'],
        ['a label naming ASYNCHRONOUS_RESPONSE only after its start', 'NOT ASYNCHRONOUS_RESPONSE'],
      ])(`${channel} labelled %s is a non-retryable extraction_too_big`, (_name, label) => {
        const err = thrownFor(reply(label));
        expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(err.message).toBe(
          `Eurostat refused the query as too large to serve (${label}). Add dimension filters or a narrower period range to reduce the result size, then retry.`,
        );
        expect(err.data).toEqual({
          reason: 'extraction_too_big',
          url: 'https://example.com',
          retryable: false,
        });
      });
    }
  });

  it('throws not_found on error id 100 (dataset not found)', () => {
    const data: JsonStatResponse = {
      error: [{ status: 404, id: 100, label: 'Dataset not found' }],
    };
    expect(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (svc as any).checkResponseErrors(data, 'https://example.com'),
    ).toThrow();
  });

  it('classifies HTTP-200 error id 100 as no_results rather than a missing dataset (#37)', () => {
    const data: JsonStatResponse = {
      error: [{ status: 200, id: 100, label: 'NO_RESULTS' }],
    };
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (svc as any).checkResponseErrors(data, 'https://example.com');
      throw new Error('Expected checkResponseErrors to throw');
    } catch (err) {
      expect((err as McpError).data).toMatchObject({ reason: 'no_results' });
      expect((err as Error).message).not.toContain('Dataset not found');
    }
  });

  it('throws invalid_dimension on error id 150', () => {
    const data: JsonStatResponse = {
      error: [{ status: 400, id: 150, label: 'Invalid dimension' }],
    };
    expect(thrownFor(data).data).toMatchObject({ reason: 'invalid_dimension' });
  });

  it('throws conflicting_params on 400 without id 150', () => {
    const data: JsonStatResponse = {
      error: [{ status: 400, id: 999, label: 'Bad request' }],
    };
    expect(thrownFor(data).data).toMatchObject({ reason: 'conflicting_params' });
  });

  it('throws serviceUnavailable for non-400/404 API errors', () => {
    const data: JsonStatResponse = {
      error: [{ status: 500, id: 0, label: 'Internal error' }],
    };
    expect(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (svc as any).checkResponseErrors(data, 'https://example.com'),
    ).toThrow();
  });

  /**
   * Every message that quotes Eurostat's label ends it with one full stop, whether the
   * label brings its own or not. Live labels do both: the time-selection refusal ends
   * "…Please choose one or the other." while id 150's ends "…is not defined".
   */
  describe('quotes the upstream label with a single closing period', () => {
    const sites: Array<[string | undefined, { status: number; id: number }, string]> = [
      ['not_found', { status: 404, id: 100 }, 'ERR_NOT_FOUND_4: XYZ is not available'],
      [
        'invalid_dimension',
        { status: 400, id: 150 },
        'INVALID_QUERY_DIMENSION: Dimension "PRECISION" is not defined',
      ],
      [
        'conflicting_params',
        { status: 400, id: 400 },
        "'TIME' parameter, 'TIME_PERIOD' parameter, 'lastTimePeriod' parameter and 'sinceTimePeriod' parameter cannot be set at the same time. Please choose one or the other",
      ],
      ['invalid_period', { status: 400, id: 400 }, "Invalid value for 'sinceTimePeriod' parameter"],
      [
        'invalid_period',
        { status: 400, id: 140 },
        'TIME_PERIOD_FILTER_SPEC_INVALID: Impossible to apply time dimension filtering',
      ],
      ['conflicting_params', { status: 400, id: 400 }, "Invalid value for 'lang' parameter"],
      [undefined, { status: 500, id: 0 }, 'Internal error'],
    ];

    for (const [reason, shape, stem] of sites) {
      for (const [ending, label] of [
        ['ending in a period', `${stem}.`],
        ['ending without one', stem],
      ] as const) {
        it(`HTTP ${shape.status} id ${shape.id} → ${reason ?? 'unclassified'}, label ${ending}`, () => {
          const err = thrownFor({ error: [{ ...shape, label }] });
          if (reason) expect(err.data).toMatchObject({ reason });
          expect(err.message).toContain(`${stem}.`);
          expect(err.message).not.toContain(`${stem}..`);
          expect(err.message).not.toMatch(/\.\./);
        });
      }
    }
  });

  it('does not throw when data has no errors or warnings', () => {
    const data: JsonStatResponse = { label: 'OK', id: ['geo'], size: [1], value: {} };
    expect(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (svc as any).checkResponseErrors(data, 'https://example.com'),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// queryDataset — conflicting param validation (pure logic, no HTTP)
// ---------------------------------------------------------------------------

describe('EurostatDataService — queryDataset param validation', () => {
  it('throws conflicting_params when geo filter and geo_level are both provided', async () => {
    const svc = new EurostatDataService(mockConfig, mockStorage);
    const ctx = createMockContext();
    await expect(
      svc.queryDataset(
        'nama_10_gdp',
        { geo: ['DE'] },
        'country',
        undefined,
        undefined,
        undefined,
        'EN',
        50,
        ctx,
      ),
    ).rejects.toMatchObject({ data: { reason: 'conflicting_params' } });
  });

  it('throws conflicting_params when lastN and sinceP are both provided', async () => {
    const svc = new EurostatDataService(mockConfig, mockStorage);
    const ctx = createMockContext();
    await expect(
      svc.queryDataset('nama_10_gdp', {}, undefined, '2020', undefined, 5, 'EN', 50, ctx),
    ).rejects.toMatchObject({ data: { reason: 'conflicting_params' } });
  });

  it('throws conflicting_params when lastN and untilP are both provided', async () => {
    const svc = new EurostatDataService(mockConfig, mockStorage);
    const ctx = createMockContext();
    await expect(
      svc.queryDataset('nama_10_gdp', {}, undefined, undefined, '2024', 3, 'EN', 50, ctx),
    ).rejects.toMatchObject({ data: { reason: 'conflicting_params' } });
  });
});

// ---------------------------------------------------------------------------
// Init/accessor pattern
// ---------------------------------------------------------------------------

describe('getEurostatDataService', () => {
  it('returns the initialized service after init', () => {
    initEurostatDataService(mockConfig, mockStorage);
    const svc = getEurostatDataService();
    expect(svc).toBeInstanceOf(EurostatDataService);
  });

  it('re-using getEurostatDataService returns the same instance', () => {
    initEurostatDataService(mockConfig, mockStorage);
    const a = getEurostatDataService();
    const b = getEurostatDataService();
    expect(a).toBe(b);
  });
});

// ---------------------------------------------------------------------------
// getDimensionValues — param building (fetch-stubbed, exercises the real HTTP path)
// ---------------------------------------------------------------------------

/** Default fetch stub: a request no test arranged fails loudly instead of returning undefined. */
async function unmockedFetch(input: unknown): Promise<Response> {
  throw new Error(`Unmocked fetch: ${String(input)}`);
}
/** A 200 JSON-stat Response. */
function okResponse(body: object): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}
/** A non-2xx Response carrying a raw Eurostat error body (as fetchWithTimeout would receive it). */
function errorResponse(status: number, body: string): Response {
  return new Response(body, { status, statusText: status === 404 ? 'Not Found' : 'Bad Request' });
}
/** A 200 SDMX-XML Response. */
function xmlResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/vnd.sdmx.structure+xml;version=2.1' },
  });
}
/** Build a minimal JSON-stat body enumerating each dimension → its ordered codes. */
function jsonStat(dims: Record<string, string[]>): JsonStatResponse {
  const id = Object.keys(dims);
  return {
    id,
    size: id.map((d) => dims[d]?.length ?? 0),
    label: 'Test Dataset',
    dimension: Object.fromEntries(
      id.map((d) => [
        d,
        {
          label: d,
          category: {
            index: Object.fromEntries((dims[d] ?? []).map((c, i) => [c, i])),
            label: Object.fromEntries((dims[d] ?? []).map((c) => [c, c])),
          },
        },
      ]),
    ),
    value: {},
  };
}

function sdmxMetadataResponse(input: string | URL, constraintXml = SDMX_CONSTRAINT_XML): Response {
  const url = new URL(String(input));
  const datasetCode = url.pathname.split('/').at(-2)?.toUpperCase() ?? 'EARN_SES_ANNUAL';
  if (url.pathname.includes('/sdmx/2.1/dataflow/')) {
    return xmlResponse(SDMX_DATAFLOW_XML.replaceAll('EARN_SES_ANNUAL', datasetCode));
  }
  if (url.pathname.includes('/sdmx/2.1/contentconstraint/')) return xmlResponse(constraintXml);
  throw new Error(`Unexpected metadata URL: ${url}`);
}

describe('EurostatDataService — dataset-scoped SDMX metadata (#44)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi
      .fn()
      .mockImplementation(async (input: string | URL) => sdmxMetadataResponse(input));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const svc = () => new EurostatDataService(mockConfig, mockStorage);

  it('builds DatasetMeta from the dataflow descendants plus content constraint', async () => {
    const meta = await svc().getDatasetInfo('earn_ses_annual', createMockContext());

    expect(meta.label).toBe('Structure of earnings survey: annual earnings');
    expect(meta.dimensions.map(({ code }) => code)).toEqual(['freq', 'unit', 'geo', 'time']);
    expect(
      meta.dimensions.find(({ code }) => code === 'time')?.sampleValues?.map(({ code }) => code),
    ).toEqual(['2002', '2006', '2010', '2014', '2018', '2022']);
    expect(meta.obsCount).toBe(6_160_543);
    expect(meta.timeRange).toEqual({ start: '2002', end: '2022' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const urls = fetchMock.mock.calls.map(([input]) => new URL(String(input)));
    const dataflow = urls.find(({ pathname }) => pathname.includes('/dataflow/'));
    const constraint = urls.find(({ pathname }) => pathname.includes('/contentconstraint/'));
    expect(dataflow?.pathname).toContain('/sdmx/2.1/dataflow/ESTAT/earn_ses_annual/1.0');
    expect(dataflow?.searchParams.get('references')).toBe('descendants');
    expect(dataflow?.searchParams.get('detail')).toBe('referencepartial');
    expect(constraint?.pathname).toContain('/sdmx/2.1/contentconstraint/ESTAT/earn_ses_annual/1.0');
  });

  it('returns every constrained time value without an observation query', async () => {
    const result = await svc().getDimensionValues(
      'earn_ses_annual',
      'time',
      undefined,
      createMockContext(),
    );
    expect(result.values.map(({ code }) => code)).toEqual([
      '2002',
      '2006',
      '2010',
      '2014',
      '2018',
      '2022',
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.every(([input]) => !String(input).includes('/statistics/'))).toBe(
      true,
    );
  });

  it('keeps country as the omitted geo_level default and exposes the effective level (#38)', async () => {
    const result = await svc().getDimensionValues(
      'earn_ses_annual',
      'geo',
      undefined,
      createMockContext(),
    );
    expect(result.geoLevel).toBe('country');
    expect(result.values).toEqual([
      { code: 'DE', label: 'Germany' },
      { code: 'FR', label: 'France' },
    ]);
  });

  it('filters an explicit geo hierarchy level and reports it', async () => {
    const result = await svc().getDimensionValues(
      'earn_ses_annual',
      'geo',
      'nuts2',
      createMockContext(),
    );
    expect(result.geoLevel).toBe('nuts2');
    expect(result.values).toEqual([{ code: 'DE11', label: 'Stuttgart' }]);
  });

  describe('the whole list beside the inline values (#99)', () => {
    it('lists every geo level, each code with its level, when geo_level is omitted', async () => {
      const result = await svc().getDimensionValues(
        'earn_ses_annual',
        'geo',
        undefined,
        createMockContext(),
      );
      expect(result.values.map(({ code }) => code)).toEqual(['DE', 'FR']);
      expect(result.listedValues).toEqual([
        { code: 'EU27_2020', label: 'European Union - 27 countries', level: 'aggregate' },
        { code: 'EA20', label: 'Euro area - 20 countries', level: 'aggregate' },
        { code: 'DE', label: 'Germany', level: 'country' },
        { code: 'FR', label: 'France', level: 'country' },
        { code: 'DE1', label: 'Baden-Württemberg', level: 'nuts1' },
        { code: 'DE11', label: 'Stuttgart', level: 'nuts2' },
        { code: 'DE111', label: 'Stuttgart, Stadtkreis', level: 'nuts3' },
      ]);
    });

    it.each(['country', 'nuts2'] as const)(
      'narrows the list to an explicit geo_level %s, the inline values at the same level',
      async (level) => {
        const result = await svc().getDimensionValues(
          'earn_ses_annual',
          'geo',
          level,
          createMockContext(),
        );
        expect(result.listedValues).toEqual(result.values.map((value) => ({ ...value, level })));
        expect(result.listedValues.length).toBeGreaterThan(0);
      },
    );

    it('gives a geo code whose LEVEL is OTH, 5 or absent level null, and no explicit level', async () => {
      fetchMock.mockImplementation(async (input: string | URL) =>
        new URL(String(input)).pathname.includes('/dataflow/')
          ? xmlResponse(DATAFLOW_WITH_UNMAPPED_LEVELS_XML)
          : xmlResponse(CONSTRAINT_WITH_UNMAPPED_LEVELS_XML),
      );
      const all = await svc().getDimensionValues(
        'earn_ses_annual',
        'geo',
        undefined,
        createMockContext(),
      );
      expect(all.listedValues.slice(-3)).toEqual(
        UNMAPPED_GEO_CODES.map((value) => ({ ...value, level: null })),
      );
      expect(all.totalCount).toBe(2);
      for (const level of ['aggregate', 'country', 'nuts1', 'nuts2', 'nuts3'] as const) {
        const one = await svc().getDimensionValues(
          'earn_ses_annual',
          'geo',
          level,
          createMockContext(),
        );
        expect(one.listedValues.map(({ code }) => code)).not.toContain('DEA_RUHR');
      }
    });

    it('lists a non-geo dimension whole, with no level, as values does', async () => {
      const result = await svc().getDimensionValues(
        'earn_ses_annual',
        'unit',
        undefined,
        createMockContext(),
      );
      expect(result.listedValues).toEqual(result.values);
      expect(result.listedValues).toHaveLength(11);
      expect(result.listedValues.some((value) => 'level' in value)).toBe(false);
    });
  });

  it('returns the full constrained value set for a non-geo dimension', async () => {
    const result = await svc().getDimensionValues(
      'earn_ses_annual',
      'unit',
      undefined,
      createMockContext(),
    );
    expect(result.geoLevel).toBeUndefined();
    expect(result.totalCount).toBe(11);
    expect(result.values.at(-1)).toEqual({ code: 'U11', label: 'Unit 11' });
  });

  it.each(['GEO', 'GeO'])(
    'resolves %s before geo validation and preserves value labels (#81)',
    async (dimension) => {
      const result = await svc().getDimensionValues(
        'earn_ses_annual',
        dimension,
        'nuts2',
        createMockContext(),
      );
      expect(result.dimensionCode).toBe('geo');
      expect(result.values).toEqual([{ code: 'DE11', label: 'Stuttgart' }]);
    },
  );

  it('resolves the SDMX time alias to the canonical time dimension (#81)', async () => {
    const result = await svc().getDimensionValues(
      'earn_ses_annual',
      'TIME_PERIOD',
      undefined,
      createMockContext(),
    );
    expect(result.dimensionCode).toBe('time');
    expect(result.values.map(({ code }) => code)).toEqual([
      '2002',
      '2006',
      '2010',
      '2014',
      '2018',
      '2022',
    ]);
  });

  it('names the loaded valid dimension codes on a genuine miss (#81)', async () => {
    await expect(
      svc().getDimensionValues('earn_ses_annual', 'absent', undefined, createMockContext()),
    ).rejects.toMatchObject({
      data: { reason: 'not_found' },
      message: expect.stringContaining('freq, unit, geo, time'),
    });
  });

  it('preserves exact identifier matches ahead of case folding and the time alias (#81)', async () => {
    const service = svc();
    const values = [{ code: 'MiXeD', label: 'Keep Case' }];
    const metadata: SdmxDatasetMetadata = {
      meta: {
        code: 'test',
        label: 'test',
        timeRange: {},
        dimensions: [
          { code: 'geo', label: 'lower' },
          { code: 'GEO', label: 'exact' },
          { code: 'time', label: 'time' },
          { code: 'TIME_PERIOD', label: 'exact alias' },
        ],
      },
      valuesByDimension: { geo: values, GEO: values, time: values, TIME_PERIOD: values },
      geoLevelsByCode: {},
    };
    const seam = service as unknown as { getSdmxMetadata(): Promise<SdmxDatasetMetadata> };
    vi.spyOn(seam, 'getSdmxMetadata').mockResolvedValue(metadata);
    for (const [dimension, label] of [
      ['GEO', 'exact'],
      ['TIME_PERIOD', 'exact alias'],
    ] as const) {
      const result = await service.getDimensionValues(
        'test',
        dimension,
        undefined,
        createMockContext(),
      );
      expect(result).toMatchObject({ dimensionCode: dimension, dimensionLabel: label, values });
    }
  });

  it('rejects geo_level paired with a resolved non-geo dimension', async () => {
    await expect(
      svc().getDimensionValues('earn_ses_annual', 'unit', 'nuts3', createMockContext()),
    ).rejects.toMatchObject({ data: { reason: 'conflicting_params' } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports an empty explicit geo level as no_results, not a missing dataset (#38)', async () => {
    fetchMock.mockImplementation(async (input: string | URL) =>
      sdmxMetadataResponse(input, SDMX_CONSTRAINT_WITHOUT_COUNTRIES_XML),
    );
    await expect(
      svc().getDimensionValues('tgs00010', 'geo', 'country', createMockContext()),
    ).rejects.toMatchObject({
      data: { reason: 'no_results', geoLevel: 'country' },
      message: expect.not.stringContaining('Dataset not found'),
    });
  });

  it('returns an empty country default with every level listed beside it, leaving no_results to the caller (#112)', async () => {
    fetchMock.mockImplementation(async (input: string | URL) =>
      sdmxMetadataResponse(input, SDMX_CONSTRAINT_WITHOUT_COUNTRIES_XML),
    );
    const result = await svc().getDimensionValues(
      'tgs00010',
      'geo',
      undefined,
      createMockContext(),
    );
    expect(result).toMatchObject({ geoLevel: 'country', values: [], totalCount: 0 });
    expect(result.listedValues.map(({ code, level }) => [code, level])).toEqual([
      ['EU27_2020', 'aggregate'],
      ['EA20', 'aggregate'],
      ['DE1', 'nuts1'],
      ['DE11', 'nuts2'],
      ['DE111', 'nuts3'],
    ]);
  });

  describe('the levels a geo_level miss names (#87)', () => {
    const captured = (name: string) =>
      readFileSync(new URL(`../fixtures/dimension-values/${name}.xml`, import.meta.url), 'utf8');
    /** Answer the two metadata reads with one captured dataflow and constraint pair. */
    const serveCaptured = (dataset: string) =>
      fetchMock.mockImplementation(async (input: string | URL) =>
        xmlResponse(
          captured(
            `${dataset}-${new URL(String(input)).pathname.includes('/dataflow/') ? 'dataflow' : 'constraint'}`,
          ),
        ),
      );

    it.each([
      {
        dataset: 'nama_10_gdp',
        fixture: 'nama-10-gdp',
        level: 'nuts3',
        failed: 'nuts3',
        offered: ['aggregate', 'country'],
      },
      {
        dataset: 'tgs00010',
        fixture: 'tgs00010',
        level: 'country',
        failed: 'country',
        offered: ['nuts2'],
      },
      {
        dataset: 'tgs00010',
        fixture: 'tgs00010',
        level: 'aggregate',
        failed: 'aggregate',
        offered: ['nuts2'],
      },
    ] as const)(
      'names $offered on $dataset at $failed, from the metadata read alone',
      async ({ dataset, fixture, level, failed, offered }) => {
        serveCaptured(fixture);
        await expect(
          svc().getDimensionValues(dataset, 'geo', level, createMockContext()),
        ).rejects.toMatchObject({
          data: {
            reason: 'no_results',
            datasetCode: dataset,
            dimension: 'geo',
            geoLevel: failed,
            availableGeoLevels: offered,
          },
          message: `Dataset "${dataset}" has no "geo" values at the "${failed}" level. It lists "geo" values at: ${offered.join(', ')}.`,
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
      },
    );

    it('returns tgs00010 with geo_level omitted as an empty country page beside its 351 nuts2 codes (#112)', async () => {
      serveCaptured('tgs00010');
      const result = await svc().getDimensionValues(
        'tgs00010',
        'geo',
        undefined,
        createMockContext(),
      );
      expect(result).toMatchObject({
        dimensionCode: 'geo',
        geoLevel: 'country',
        values: [],
        totalCount: 0,
      });
      expect(result.listedValues).toHaveLength(351);
      expect(new Set(result.listedValues.map(({ level }) => level))).toEqual(new Set(['nuts2']));
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('reads the levels from the constraint, in GEO_LEVEL_VALUES order', async () => {
      fetchMock.mockImplementation(async (input: string | URL) =>
        sdmxMetadataResponse(
          input,
          SDMX_CONSTRAINT_WITHOUT_COUNTRIES_XML.replace(
            '<c:Value>EU27_2020</c:Value><c:Value>EA20</c:Value><c:Value>DE1</c:Value><c:Value>DE11</c:Value><c:Value>DE111</c:Value>',
            '<c:Value>DE111</c:Value><c:Value>DE1</c:Value><c:Value>EA20</c:Value>',
          ),
        ),
      );
      await expect(
        svc().getDimensionValues('earn_ses_annual', 'geo', 'nuts2', createMockContext()),
      ).rejects.toMatchObject({
        data: { availableGeoLevels: ['aggregate', 'nuts1', 'nuts3'] },
        message:
          'Dataset "earn_ses_annual" has no "geo" values at the "nuts2" level. It lists "geo" values at: aggregate, nuts1, nuts3.',
      });
    });

    it('says so when no geo code carries a level', async () => {
      fetchMock.mockImplementation(async (input: string | URL) =>
        new URL(String(input)).pathname.includes('/dataflow/')
          ? xmlResponse(
              SDMX_DATAFLOW_XML.replaceAll('EARN_SES_ANNUAL', 'X').replaceAll(
                /<c:Annotations><c:Annotation><c:AnnotationTitle>[^<]*<\/c:AnnotationTitle><c:AnnotationType>LEVEL<\/c:AnnotationType><\/c:Annotation><\/c:Annotations>/g,
                '',
              ),
            )
          : xmlResponse(SDMX_CONSTRAINT_XML),
      );
      const service = svc();
      await expect(
        service.getDimensionValues('x', 'geo', 'country', createMockContext()),
      ).rejects.toMatchObject({
        data: { reason: 'no_results', geoLevel: 'country', availableGeoLevels: ['other'] },
        message:
          'Dataset "x" has no "geo" values at the "country" level. None of its "geo" codes carries a NUTS level.',
      });
      // With geo_level omitted every constrained code comes back inline, geoLevel absent, and level null in listedValues (#125).
      const omitted = await service.getDimensionValues('x', 'geo', undefined, createMockContext());
      expect(omitted.geoLevel).toBeUndefined();
      expect(omitted.totalCount).toBe(7);
      expect(omitted.values.map(({ code }) => code)).toEqual([
        'EU27_2020',
        'EA20',
        'DE',
        'FR',
        'DE1',
        'DE11',
        'DE111',
      ]);
      expect(omitted.listedValues.map(({ code, level }) => [code, level])).toEqual(
        ['EU27_2020', 'EA20', 'DE', 'FR', 'DE1', 'DE11', 'DE111'].map((code) => [code, null]),
      );
    });
  });

  describe('unleveled geo dimensions (#125)', () => {
    const captured = (name: string) =>
      readFileSync(new URL(`../fixtures/dimension-values/${name}.xml`, import.meta.url), 'utf8');
    const serveCaptured = (fixture: string) =>
      fetchMock.mockImplementation(async (input: string | URL) =>
        xmlResponse(
          captured(
            `${fixture}-${new URL(String(input)).pathname.includes('/dataflow/') ? 'dataflow' : 'constraint'}`,
          ),
        ),
      );

    it('lists all 44 city geo codes on prc_colc_rents when geo_level is omitted, with geoLevel absent and null levels in listedValues', async () => {
      serveCaptured('prc-colc-rents');
      const service = svc();
      const result = await service.getDimensionValues(
        'prc_colc_rents',
        'geo',
        undefined,
        createMockContext(),
      );
      expect(result.dimensionCode).toBe('geo');
      expect(result.geoLevel).toBeUndefined();
      expect('geoLevel' in result).toBe(false);
      expect(result.totalCount).toBe(44);
      expect(result.values).toHaveLength(44);
      expect(result.values[0]).toEqual({ code: 'BE_CAP', label: 'Bruxelles/Brussel' });
      expect(result.values.at(-1)).toEqual({ code: 'XK_CAP', label: 'Prishtinë' });
      expect(result.values.every((v) => !('level' in v))).toBe(true);
      expect(result.listedValues).toHaveLength(44);
      expect(result.listedValues.every(({ level }) => level === null)).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Returns a fresh array so mutating one call does not corrupt the cached metadata.
      result.values.pop();
      const second = await service.getDimensionValues(
        'prc_colc_rents',
        'geo',
        undefined,
        createMockContext(),
      );
      expect(second.values).toHaveLength(44);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('lists all 17 EU-institution geo codes (LEVEL=OTH only) on bop_euins6_a when geo_level is omitted', async () => {
      serveCaptured('bop-euins6-a');
      const result = await svc().getDimensionValues(
        'bop_euins6_a',
        'geo',
        undefined,
        createMockContext(),
      );
      expect(result.dimensionCode).toBe('geo');
      expect(result.geoLevel).toBeUndefined();
      expect(result.totalCount).toBe(17);
      expect(result.values).toHaveLength(17);
      expect(result.values.slice(0, 3).map(({ code }) => code)).toEqual([
        'EUI_X_EAI',
        'PARL',
        'CONS',
      ]);
      expect(result.values.at(-1)).toEqual({ code: 'IF', label: 'Investment Facility' });
      expect(result.listedValues).toHaveLength(17);
      expect(result.listedValues.every(({ level }) => level === null)).toBe(true);
    });

    it.each(GEO_LEVEL_VALUES)(
      'still rejects explicit NUTS geo_level "%s" on prc_colc_rents and bop_euins6_a as no_results with availableGeoLevels: ["other"]',
      async (level) => {
        for (const [dataset, fixture] of [
          ['prc_colc_rents', 'prc-colc-rents'],
          ['bop_euins6_a', 'bop-euins6-a'],
        ] as const) {
          serveCaptured(fixture);
          await expect(
            svc().getDimensionValues(dataset, 'geo', level, createMockContext()),
          ).rejects.toMatchObject({
            data: {
              reason: 'no_results',
              datasetCode: dataset,
              dimension: 'geo',
              geoLevel: level,
              availableGeoLevels: ['other'],
            },
            message: `Dataset "${dataset}" has no "geo" values at the "${level}" level. None of its "geo" codes carries a NUTS level.`,
          });
        }
      },
    );

    it('returns an empty list with geoLevel omitted when a dataset constrains geo to zero values, and still rejects explicit geo_level including "other"', async () => {
      fetchMock.mockImplementation(async (input: string | URL) =>
        sdmxMetadataResponse(
          input,
          SDMX_CONSTRAINT_XML.replace(
            /<c:KeyValue id="geo">[\s\S]*?<\/c:KeyValue>/,
            '<c:KeyValue id="geo"></c:KeyValue>',
          ),
        ),
      );
      const service = svc();
      const omitted = await service.getDimensionValues(
        'earn_ses_annual',
        'geo',
        undefined,
        createMockContext(),
      );
      expect(omitted.geoLevel).toBeUndefined();
      expect(omitted.values).toEqual([]);
      expect(omitted.totalCount).toBe(0);
      expect(omitted.listedValues).toEqual([]);

      for (const level of ['country', 'other'] as const) {
        await expect(
          service.getDimensionValues('earn_ses_annual', 'geo', level, createMockContext()),
        ).rejects.toMatchObject({
          data: { reason: 'no_results', geoLevel: level, availableGeoLevels: [] },
          message: `Dataset "earn_ses_annual" has no "geo" values at the "${level}" level. It lists no "geo" values.`,
        });
      }
    });

    it('keeps the country default on env_air_no2 (mixed 1 aggregate + 30 unleveled capitals) and prc_hicp_ctr (aggregate-only)', async () => {
      serveCaptured('env-air-no2');
      const envOmitted = await svc().getDimensionValues(
        'env_air_no2',
        'geo',
        undefined,
        createMockContext(),
      );
      expect(envOmitted).toMatchObject({
        dimensionCode: 'geo',
        geoLevel: 'country',
        values: [],
        totalCount: 0,
      });
      expect(envOmitted.listedValues).toHaveLength(31);
      expect(envOmitted.listedValues[0]).toMatchObject({ code: 'EU27_2020', level: 'aggregate' });
      expect(envOmitted.listedValues.slice(1).every(({ level }) => level === null)).toBe(true);

      await expect(
        svc().getDimensionValues('env_air_no2', 'geo', 'country', createMockContext()),
      ).rejects.toMatchObject({
        data: { reason: 'no_results', availableGeoLevels: ['aggregate', 'other'] },
        message:
          'Dataset "env_air_no2" has no "geo" values at the "country" level. It lists "geo" values at: aggregate, other.',
      });
      const envAgg = await svc().getDimensionValues(
        'env_air_no2',
        'geo',
        'aggregate',
        createMockContext(),
      );
      expect(envAgg.values.map(({ code }) => code)).toEqual(['EU27_2020']);

      serveCaptured('prc-hicp-ctr');
      const hicpOmitted = await svc().getDimensionValues(
        'prc_hicp_ctr',
        'geo',
        undefined,
        createMockContext(),
      );
      expect(hicpOmitted).toMatchObject({
        dimensionCode: 'geo',
        geoLevel: 'country',
        values: [],
        totalCount: 0,
      });
      expect(hicpOmitted.listedValues).toHaveLength(1);
      expect(hicpOmitted.listedValues[0]).toMatchObject({ code: 'EA', level: 'aggregate' });
    });
  });

  describe('geo_level "other" for unmapped geo codes (#131)', () => {
    const captured = (name: string) =>
      readFileSync(new URL(`../fixtures/dimension-values/${name}.xml`, import.meta.url), 'utf8');
    const serveCaptured = (fixture: string) =>
      fetchMock.mockImplementation(async (input: string | URL) =>
        xmlResponse(
          captured(
            `${fixture}-${new URL(String(input)).pathname.includes('/dataflow/') ? 'dataflow' : 'constraint'}`,
          ),
        ),
      );

    it('keeps GEO_LEVEL_VALUES to the 5 NUTS levels and extends DIMENSION_GEO_LEVEL_VALUES with "other"', () => {
      expect(GEO_LEVEL_VALUES).toEqual(['aggregate', 'country', 'nuts1', 'nuts2', 'nuts3']);
      expect(DIMENSION_GEO_LEVEL_VALUES).toEqual([
        'aggregate',
        'country',
        'nuts1',
        'nuts2',
        'nuts3',
        'other',
      ]);
    });

    it('lists all 30 LEVEL=5 capitals on env_air_no2 with geo_level "other" and level null in listedValues', async () => {
      serveCaptured('env-air-no2');
      const service = svc();
      const result = await service.getDimensionValues(
        'env_air_no2',
        'geo',
        'other',
        createMockContext(),
      );
      expect(result.dimensionCode).toBe('geo');
      expect(result.geoLevel).toBe('other');
      expect(result.totalCount).toBe(30);
      expect(result.values).toHaveLength(30);
      expect(result.values[0]).toEqual({ code: 'BE_CAP', label: 'Bruxelles/Brussel' });
      expect(result.values.at(-1)).toEqual({ code: 'CH_CAP', label: 'Bern' });
      expect(result.values.map(({ code }) => code)).not.toContain('EU27_2020');
      expect(result.values.map(({ code }) => code)).toContain('EL_CAP');
      expect(result.listedValues).toHaveLength(30);
      expect(result.listedValues.every(({ level }) => level === null)).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Mutating returned values does not corrupt cached metadata; warm cache adds 0 upstream calls.
      result.values.pop();
      const again = await service.getDimensionValues(
        'env_air_no2',
        'geo',
        'other',
        createMockContext(),
      );
      expect(again.values).toHaveLength(30);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('lists all 29 LEVEL=OTH codes on rail_go_natlreg and includes "other" in availableGeoLevels on country miss', async () => {
      serveCaptured('rail-go-natlreg');
      const service = svc();
      const other = await service.getDimensionValues(
        'rail_go_natlreg',
        'geo',
        'other',
        createMockContext(),
      );
      expect(other.geoLevel).toBe('other');
      expect(other.totalCount).toBe(29);
      expect(other.values[0]).toEqual({ code: 'BE_NAL', label: 'Belgium, not allocated' });
      expect(other.values.at(-1)).toEqual({
        code: 'UK_NAL',
        label: 'United Kingdom, not allocated',
      });
      expect(other.values.map(({ code }) => code)).toContain('DEA_RUHR');
      expect(other.values.map(({ code }) => code)).toContain('EL_NAL');
      expect(other.listedValues).toHaveLength(29);
      expect(other.listedValues.every(({ level }) => level === null)).toBe(true);

      await expect(
        service.getDimensionValues('rail_go_natlreg', 'geo', 'country', createMockContext()),
      ).rejects.toMatchObject({
        data: {
          reason: 'no_results',
          geoLevel: 'country',
          availableGeoLevels: ['aggregate', 'nuts1', 'nuts2', 'nuts3', 'other'],
        },
        message:
          'Dataset "rail_go_natlreg" has no "geo" values at the "country" level. It lists "geo" values at: aggregate, nuts1, nuts2, nuts3, other.',
      });

      const omitted = await service.getDimensionValues(
        'rail_go_natlreg',
        'geo',
        undefined,
        createMockContext(),
      );
      expect(omitted).toMatchObject({ geoLevel: 'country', totalCount: 0, values: [] });
      expect(omitted.listedValues).toHaveLength(143);
      expect(omitted.listedValues.filter(({ level }) => level === null)).toHaveLength(29);
    });

    it('lists the 2 LEVEL=OTH codes on apri_lrnt under "other" while keeping 26 countries as omitted default', async () => {
      serveCaptured('apri-lrnt');
      const service = svc();
      const other = await service.getDimensionValues(
        'apri_lrnt',
        'geo',
        'other',
        createMockContext(),
      );
      expect(other.geoLevel).toBe('other');
      expect(other.totalCount).toBe(2);
      expect(other.values.map(({ code }) => code)).toEqual(['NO01_02_031-033', 'NO034_041_042']);
      expect(other.listedValues.every(({ level }) => level === null)).toBe(true);

      const omitted = await service.getDimensionValues(
        'apri_lrnt',
        'geo',
        undefined,
        createMockContext(),
      );
      expect(omitted.geoLevel).toBe('country');
      expect(omitted.totalCount).toBe(26);
      expect(omitted.listedValues).toHaveLength(282);
    });

    it('returns LEVEL=OTH, LEVEL=5, and unannotated geo codes (DEA_RUHR, DE_CAP, EXT_EA21) under geo_level "other"', async () => {
      fetchMock.mockImplementation(async (input: string | URL) =>
        new URL(String(input)).pathname.includes('/dataflow/')
          ? xmlResponse(DATAFLOW_WITH_UNMAPPED_LEVELS_XML)
          : xmlResponse(CONSTRAINT_WITH_UNMAPPED_LEVELS_XML),
      );
      const other = await svc().getDimensionValues(
        'earn_ses_annual',
        'geo',
        'other',
        createMockContext(),
      );
      expect(other.geoLevel).toBe('other');
      expect(other.totalCount).toBe(3);
      expect(other.values).toEqual(UNMAPPED_GEO_CODES);
      expect(other.listedValues).toEqual(
        UNMAPPED_GEO_CODES.map((value) => ({ ...value, level: null })),
      );
    });

    it('accepts explicit geo_level "other" on unleveled datasets prc_colc_rents and bop_euins6_a', async () => {
      for (const [dataset, fixture, count] of [
        ['prc_colc_rents', 'prc-colc-rents', 44],
        ['bop_euins6_a', 'bop-euins6-a', 17],
      ] as const) {
        serveCaptured(fixture);
        const result = await svc().getDimensionValues(dataset, 'geo', 'other', createMockContext());
        expect(result.dimensionCode).toBe('geo');
        expect(result.geoLevel).toBe('other');
        expect(result.totalCount).toBe(count);
        expect(result.values).toHaveLength(count);
        expect(result.listedValues).toHaveLength(count);
        expect(result.listedValues.every(({ level }) => level === null)).toBe(true);
      }
    });

    it('rejects geo_level "other" on pure-NUTS datasets nama_10_gdp and tgs00010 with unchanged availableGeoLevels', async () => {
      for (const [dataset, fixture, offered] of [
        ['nama_10_gdp', 'nama-10-gdp', ['aggregate', 'country']],
        ['tgs00010', 'tgs00010', ['nuts2']],
      ] as const) {
        serveCaptured(fixture);
        await expect(
          svc().getDimensionValues(dataset, 'geo', 'other', createMockContext()),
        ).rejects.toMatchObject({
          data: {
            reason: 'no_results',
            datasetCode: dataset,
            dimension: 'geo',
            geoLevel: 'other',
            availableGeoLevels: offered,
          },
          message: `Dataset "${dataset}" has no "geo" values at the "other" level. It lists "geo" values at: ${offered.join(', ')}.`,
        });
      }
    });

    it('rejects geo_level "other" on a non-geo dimension as conflicting_params', async () => {
      await expect(
        svc().getDimensionValues('earn_ses_annual', 'unit', 'other', createMockContext()),
      ).rejects.toMatchObject({
        data: { reason: 'conflicting_params', dimension: 'unit', geoLevel: 'other' },
      });
    });
  });

  it('preserves unknown datasets as not_found', async () => {
    fetchMock.mockImplementation(async () =>
      errorResponse(404, '<mes:ErrorMessage>Not found</mes:ErrorMessage>'),
    );
    await expect(
      svc().getDatasetInfo('nonexistent_xyz', createMockContext()),
    ).rejects.toMatchObject({ data: { reason: 'not_found' } });
  });

  describe('non-geo classification LEVEL filtering (#122)', () => {
    beforeEach(() => {
      fetchMock.mockImplementation(async (input: string | URL) =>
        new URL(String(input)).pathname.includes('/dataflow/')
          ? xmlResponse(LEVELED_DATAFLOW_XML)
          : xmlResponse(LEVELED_CONSTRAINT_XML),
      );
    });

    it('returns verbatim level on non-geo values, lists availableLevels canonically, and sets null for unannotated codes in listedValues', async () => {
      const result = await svc().getDimensionValues(
        'prc_hicp_minr',
        'citizen',
        undefined,
        createMockContext(),
      );
      expect(result.hasLevels).toBe(true);
      expect(result.availableLevels).toEqual(['AGG', '0', '10', 'OTH', 'ZZ']);
      expect(result.values.find(({ code }) => code === 'UNANN')).not.toHaveProperty('level');
      expect(result.listedValues.find(({ code }) => code === 'UNANN')).toEqual({
        code: 'UNANN',
        label: 'Unannotated citizen code',
        level: null,
      });
      expect(result.listedValues.find(({ code }) => code === 'BE')).toEqual({
        code: 'BE',
        label: 'Belgium',
        level: '0',
      });
    });

    it('filters case-insensitively, trims/deduplicates, treats empty/blank arrays as unset, and excludes unannotated codes when active', async () => {
      const service = svc();
      const level1 = await service.getDimensionValues(
        'prc_hicp_minr',
        'coicop18',
        undefined,
        createMockContext(),
        [' 1 ', '1'],
      );
      expect(level1.totalCount).toBe(4);
      expect(level1.values.map(({ code }) => code)).toEqual(['CP01', 'CP02', 'CP03', 'CP04']);
      expect(level1.values.every(({ level }) => level === '1')).toBe(true);
      expect(level1.listedValues).toHaveLength(4);

      const agg = await service.getDimensionValues(
        'prc_hicp_minr',
        'COICOP18',
        undefined,
        createMockContext(),
        ['agg', 'AGG'],
      );
      expect(agg.dimensionCode).toBe('coicop18');
      expect(agg.values.map(({ code }) => code)).toEqual(['TOTAL', 'NRG']);

      // Empty and all-blank arrays behave identically to undefined.
      for (const empty of [[], ['  ', '\t']]) {
        const unset = await service.getDimensionValues(
          'prc_hicp_minr',
          'coicop18',
          undefined,
          createMockContext(),
          empty,
        );
        expect(unset.totalCount).toBe(12);
      }

      // Active level filter excludes unannotated codes in a mixed dimension.
      const zero = await service.getDimensionValues(
        'prc_hicp_minr',
        'citizen',
        undefined,
        createMockContext(),
        ['0'],
      );
      expect(zero.values.map(({ code }) => code)).toEqual(['BE', 'DE', 'FR']);
      expect(zero.listedValues.map(({ code }) => code)).toEqual(['BE', 'DE', 'FR']);
    });

    it('rejects non-empty level on geo as conflicting_params, while allowing empty/blank arrays', async () => {
      const service = svc();
      for (const dim of ['geo', 'GEO']) {
        await expect(
          service.getDimensionValues('prc_hicp_minr', dim, undefined, createMockContext(), ['0']),
        ).rejects.toMatchObject({ data: { reason: 'conflicting_params', dimension: 'geo' } });
      }
      const allowed = await service.getDimensionValues(
        'prc_hicp_minr',
        'geo',
        undefined,
        createMockContext(),
        ['  '],
      );
      expect(allowed.geoLevel).toBe('country');
      expect(allowed.values.map(({ code }) => code)).toEqual(['DE', 'FR']);
    });

    it('rejects level on a flat dimension as no_levels', async () => {
      await expect(
        svc().getDimensionValues('prc_hicp_minr', 'unit', undefined, createMockContext(), ['1']),
      ).rejects.toMatchObject({
        data: { reason: 'no_levels', dimension: 'unit' },
      });
    });

    it('rejects all-unmatched levels as no_results carrying canonical availableLevels and flags partial misses', async () => {
      const service = svc();
      await expect(
        service.getDimensionValues('prc_hicp_minr', 'coicop18', undefined, createMockContext(), [
          '99',
        ]),
      ).rejects.toMatchObject({
        data: {
          reason: 'no_results',
          dimension: 'coicop18',
          availableLevels: ['AGG', '1', '2', '3', '4', '5'],
        },
      });

      const partial = await service.getDimensionValues(
        'prc_hicp_minr',
        'coicop18',
        undefined,
        createMockContext(),
        ['1', '99'],
      );
      expect(partial.totalCount).toBe(4);
      expect(partial.unmatchedLevels).toEqual(['99']);
      expect(partial.availableLevels).toEqual(['AGG', '1', '2', '3', '4', '5']);
    });
  });
});

describe('EurostatDataService — getDimensionValues param building', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const svc = () => new EurostatDataService(mockConfig, mockStorage);

  it('geo without geo_level applies the documented country default', async () => {
    fetchMock.mockImplementation(async (input: string | URL) => sdmxMetadataResponse(input));
    const res = await svc().getDimensionValues(
      'earn_ses_annual',
      'geo',
      undefined,
      createMockContext(),
    );
    expect(res.geoLevel).toBe('country');
    expect(res.values.map(({ code }) => code)).toEqual(['DE', 'FR']);
  });

  it('geo with an explicit geo_level uses that value', async () => {
    fetchMock.mockImplementation(async (input: string | URL) => sdmxMetadataResponse(input));
    const result = await svc().getDimensionValues(
      'earn_ses_annual',
      'geo',
      'aggregate',
      createMockContext(),
    );
    expect(result.geoLevel).toBe('aggregate');
    expect(result.values.map(({ code }) => code)).toEqual(['EU27_2020', 'EA20']);
  });

  it('a non-time categorical dimension uses its full content-constraint set', async () => {
    fetchMock.mockImplementation(async (input: string | URL) => sdmxMetadataResponse(input));
    const res = await svc().getDimensionValues(
      'earn_ses_annual',
      'unit',
      undefined,
      createMockContext(),
    );
    expect(res.totalCount).toBe(11);
    expect(res.geoLevel).toBeUndefined();
    expect(fetchMock.mock.calls.every(([input]) => !String(input).includes('/statistics/'))).toBe(
      true,
    );
  });

  it('time enumerates the full constraint rather than an observation slice', async () => {
    fetchMock.mockImplementation(async (input: string | URL) => sdmxMetadataResponse(input));
    const res = await svc().getDimensionValues(
      'earn_ses_annual',
      'time',
      undefined,
      createMockContext(),
    );
    expect(res.totalCount).toBe(6);
    expect(res.values[0]?.code).toBe('2002');
    expect(res.values.at(-1)?.code).toBe('2022');
  });

  it('rejects geo_level paired with a non-geo dimension instead of ignoring it', async () => {
    fetchMock.mockImplementation(async (input: string | URL) => sdmxMetadataResponse(input));
    await expect(
      svc().getDimensionValues('nama_10_gdp', 'unit', 'nuts3', createMockContext()),
    ).rejects.toMatchObject({ data: { reason: 'conflicting_params' } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('surfaces malformed structure metadata as a non-retryable upstream fault', async () => {
    fetchMock.mockImplementation(async () => xmlResponse('<m:Structure/>'));
    await expect(
      svc().getDimensionValues('nama_10_gdp', 'unit', undefined, createMockContext()),
    ).rejects.toMatchObject({ data: { reason: 'upstream_fault', retryable: false } });
  });
});

// ---------------------------------------------------------------------------
// getDatasetInfo — public metadata contract over the two SDMX structure requests
// ---------------------------------------------------------------------------

describe('EurostatDataService — getDatasetInfo time coverage', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const svc = () => new EurostatDataService(mockConfig, mockStorage);
  it('reports the dataset-wide period count from the content constraint', async () => {
    fetchMock.mockImplementation(async (input: string | URL) => sdmxMetadataResponse(input));

    const meta = await svc().getDatasetInfo('earn_ses_annual', createMockContext());

    const time = meta.dimensions.find((d) => d.code === 'time');
    expect(time?.valuesCount).toBe(6);
    expect(time?.sampleValues?.[0]?.code).toBe('2002');
    expect(meta.dimensions.find((d) => d.code === 'geo')?.valuesCount).toBe(7);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('preserves annotation-backed fields in the public DatasetMeta contract', async () => {
    fetchMock.mockImplementation(async (input: string | URL) => sdmxMetadataResponse(input));
    const meta = await svc().getDatasetInfo('earn_ses_annual', createMockContext());
    expect(meta.label).toBe('Structure of earnings survey: annual earnings');
    expect(meta.obsCount).toBe(6_160_543);
    expect(meta.timeRange).toEqual({ start: '2002', end: '2022' });
    expect(meta.lastUpdated).toBe('2026-02-09T23:00:00+0100');
    expect(meta.metadataUrl).toBe('https://example.test/earn_ses_esms.htm');
  });

  it('still fails when the primary metadata source reports an unknown dataset', async () => {
    fetchMock.mockImplementation(async () => errorResponse(404, 'not found'));
    await expect(
      svc().getDatasetInfo('nonexistent_xyz', createMockContext()),
    ).rejects.toMatchObject({ data: { reason: 'not_found' } });
  });
});

// ---------------------------------------------------------------------------
// getDimensionOrder — the positional key order a filtered bulk download needs
// ---------------------------------------------------------------------------

/** The Statistics API's HTTP-413 refusal of an extraction, as Eurostat sends it. */
const EXTRACTION_TOO_BIG =
  '{ "error": [{"status": 413,"id": 413,"label": "EXTRACTION_TOO_BIG: The requested extraction is too big, estimated 5821200 rows, max authorised is 5000000, please change your filters to reduce the extraction size"}]}';

/** The SOAP fault the structure endpoint returns for a code it does not know. */
const DSD_NOT_FOUND =
  '<?xml version="1.0" encoding="UTF-8"?><S:Fault xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><faultcode>100</faultcode><faultstring>ERR_NOT_FOUND_4: NONEXISTENT_XYZ (DATA_STRUCTURE:ESTAT,*) is not available for dissemination.</faultstring></S:Fault>';

describe('EurostatDataService — getDimensionOrder (#57)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const svc = () => new EurostatDataService(mockConfig, mockStorage);
  const requested = () => fetchMock.mock.calls.map(([input]) => new URL(String(input)));

  /**
   * Answers both sources a dimension order can be read from — the Statistics API's
   * one-period slice and the SDMX structure definition — with the same order, so
   * the assertion pins what the method returns rather than where it reads it.
   */
  const bothSources =
    (statistics: () => Response) =>
    async (input: string | URL): Promise<Response> => {
      const url = new URL(String(input));
      if (url.pathname.includes('/sdmx/2.1/datastructure/')) {
        return xmlResponse(sdmxDataStructureXml());
      }
      if (url.pathname.includes('/statistics/1.0/data/')) return statistics();
      throw new Error(`Unexpected URL: ${url}`);
    };

  it('returns the key dimensions in key order, time excluded', async () => {
    fetchMock.mockImplementation(
      bothSources(() =>
        okResponse(
          jsonStat(
            Object.fromEntries([
              ...EARN_SES_ANNUAL_DIMENSIONS.map((dim) => [dim, ['X']]),
              ['time', ['2022']],
            ]),
          ),
        ),
      ),
    );
    await expect(svc().getDimensionOrder('earn_ses_annual', createMockContext())).resolves.toEqual(
      EARN_SES_ANNUAL_DIMENSIONS,
    );
  });

  it('resolves when the unfiltered latest-period slice exceeds the extraction limit', async () => {
    fetchMock.mockImplementation(bothSources(() => errorResponse(413, EXTRACTION_TOO_BIG)));
    await expect(svc().getDimensionOrder('earn_ses_annual', createMockContext())).resolves.toEqual(
      EARN_SES_ANNUAL_DIMENSIONS,
    );
  });

  it('reads the latest structure definition and never requests observations', async () => {
    fetchMock.mockImplementation(bothSources(() => errorResponse(413, EXTRACTION_TOO_BIG)));
    await svc().getDimensionOrder('earn_ses_annual', createMockContext());

    const urls = requested();
    expect(urls.some(({ pathname }) => pathname.includes('/statistics/'))).toBe(false);
    expect(urls).toHaveLength(1);
    // Unversioned: a pinned `/1.0` answers with the dataset's first structure, not its current one.
    expect(urls[0]?.pathname).toMatch(/\/sdmx\/2\.1\/datastructure\/ESTAT\/earn_ses_annual$/);
    expect(urls[0]?.search).toBe('');
  });

  it('orders by the position attribute rather than document order', async () => {
    fetchMock.mockImplementation(async () =>
      xmlResponse(
        sdmxDataStructureXml([
          { id: 'geo', position: 4 },
          { id: 'freq', position: 1 },
          { id: 'na_item', position: 3 },
          { id: 'unit', position: 2 },
        ]),
      ),
    );
    await expect(svc().getDimensionOrder('nama_10_gdp', createMockContext())).resolves.toEqual([
      'freq',
      'unit',
      'na_item',
      'geo',
    ]);
  });

  it('reports an unknown dataset as not_found', async () => {
    fetchMock.mockImplementation(async () => errorResponse(404, DSD_NOT_FOUND));
    await expect(
      svc().getDimensionOrder('nonexistent_xyz', createMockContext()),
    ).rejects.toMatchObject({ data: { reason: 'not_found' } });
  });

  it('reports a structure definition with no dimension list as a non-retryable upstream fault', async () => {
    fetchMock.mockImplementation(async () => xmlResponse('<m:Structure/>'));
    await expect(
      svc().getDimensionOrder('earn_ses_annual', createMockContext()),
    ).rejects.toMatchObject({ data: { reason: 'upstream_fault', retryable: false } });
  });

  it('reports a structure definition with only a time dimension as an upstream fault', async () => {
    fetchMock.mockImplementation(async () => xmlResponse(sdmxDataStructureXml([])));
    await expect(
      svc().getDimensionOrder('earn_ses_annual', createMockContext()),
    ).rejects.toMatchObject({ data: { reason: 'upstream_fault' } });
  });
});

// ---------------------------------------------------------------------------
// An unavailable structure endpoint — every caller of the SDMX structure fetch
// ---------------------------------------------------------------------------

describe('EurostatDataService — an unavailable SDMX structure endpoint', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const svc = () => new EurostatDataService(mockConfig, mockStorage);
  const unavailable = () =>
    new Response('Service Unavailable', { status: 503, statusText: 'Service Unavailable' });

  /**
   * Settle `run` past the retry backoff without waiting it out. Four attempts back off
   * 1 s, 2 s and 4 s, each up to 25% longer with jitter, so 60 s clears every schedule.
   */
  async function settle<T>(run: Promise<T>): Promise<T | McpError> {
    const outcome = run.then(
      (value) => value,
      (error: unknown) => error as McpError,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    return outcome;
  }

  it('fails the dimension-order read as a retryable upstream_fault once every attempt answered 503', async () => {
    fetchMock.mockImplementation(async () => unavailable());
    const err = (await settle(
      svc().getDimensionOrder('DS-045409', createMockContext()),
    )) as McpError;
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({
      reason: 'upstream_fault',
      retryable: true,
      status: 503,
      datasetCode: 'DS-045409',
    });
    expect(err.message).toContain('"DS-045409"');
    expect(err.message).toContain('HTTP 503');
    // The retry loop ran to exhaustion before the failure was classified.
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('fails the dataset metadata load the same way, after retrying both structure reads', async () => {
    fetchMock.mockImplementation(async () => unavailable());
    const err = (await settle(svc().getDatasetInfo('DS-045409', createMockContext()))) as McpError;
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_fault', retryable: true, status: 503 });
    const paths = fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname);
    expect(paths.filter((p) => p.includes('/dataflow/'))).toHaveLength(4);
    expect(paths.filter((p) => p.includes('/contentconstraint/'))).toHaveLength(4);
  });

  it('fails the dimension-values metadata load the same way', async () => {
    fetchMock.mockImplementation(async () => unavailable());
    const err = (await settle(
      svc().getDimensionValues('nama_10_gdp', 'geo', undefined, createMockContext()),
    )) as McpError;
    expect(err.data).toMatchObject({ reason: 'upstream_fault', retryable: true, status: 503 });
  });

  it('classifies a network failure that outlasts the retries as a retryable upstream_fault', async () => {
    fetchMock.mockImplementation(async () => {
      throw new TypeError('fetch failed');
    });
    const err = (await settle(
      svc().getDimensionOrder('nama_10_gdp', createMockContext()),
    )) as McpError;
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_fault', retryable: true });
    expect(err.message).toContain('could not be reached');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('still answers when the endpoint recovers inside the retry budget', async () => {
    fetchMock
      .mockImplementationOnce(async () => unavailable())
      .mockImplementationOnce(async () => unavailable())
      .mockImplementation(async () => xmlResponse(sdmxDataStructureXml()));
    await expect(
      settle(svc().getDimensionOrder('earn_ses_annual', createMockContext())),
    ).resolves.toEqual(EARN_SES_ANNUAL_DIMENSIONS);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('leaves a 404 as not_found, on one attempt', async () => {
    fetchMock.mockImplementation(async () => errorResponse(404, DSD_NOT_FOUND));
    const err = (await settle(
      svc().getDimensionOrder('nonexistent_xyz', createMockContext()),
    )) as McpError;
    expect(err.data).toMatchObject({ reason: 'not_found' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('leaves a cancelled read as a cancellation, not an upstream fault', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation(async () => {
      controller.abort();
      return unavailable();
    });
    const err = (await settle(
      svc().getDimensionOrder('nama_10_gdp', createMockContext({ signal: controller.signal })),
    )) as McpError;
    expect((err.data as { reason?: string } | undefined)?.reason).not.toBe('upstream_fault');
  });
});

// ---------------------------------------------------------------------------
// queryDataset — filter normalization (fetch-stubbed)
// ---------------------------------------------------------------------------

describe('EurostatDataService — queryDataset filter normalization', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A response with one decodable observation, so queryDataset does not throw no_results. */
  const oneObservation = () => ({
    ...jsonStat({ geo: ['DE'], time: ['2024'] }),
    value: { '0': 4_000_000 },
  });
  const svc = () => new EurostatDataService(mockConfig, mockStorage);
  const paramsOf = (callIndex: number): URLSearchParams =>
    new URL(String(fetchMock.mock.calls[callIndex]?.[0])).searchParams;

  it('drops zero-length filter arrays from both the request and the applied set', async () => {
    fetchMock.mockResolvedValue(okResponse(oneObservation()));
    const res = await svc().queryDataset(
      'nama_10_gdp',
      { unit: ['CP_MEUR'], geo: [] },
      undefined,
      undefined,
      undefined,
      1,
      'EN',
      50,
      createMockContext(),
    );
    const p = paramsOf(0);
    expect(p.getAll('unit')).toEqual(['CP_MEUR']);
    expect(p.has('geo')).toBe(false);
    // The caller is told what was sent, not what was asked for.
    expect(res.appliedFilters).toEqual({ unit: ['CP_MEUR'] });
  });

  it('does not treat an empty geo array as conflicting with geo_level', async () => {
    fetchMock.mockResolvedValue(okResponse(oneObservation()));
    const res = await svc().queryDataset(
      'nama_10_gdp',
      { geo: [] },
      'country',
      undefined,
      undefined,
      1,
      'EN',
      50,
      createMockContext(),
    );
    // geo: [] places no restriction, so it cannot conflict with geo_level.
    expect(paramsOf(0).get('geoLevel')).toBe('country');
    expect(paramsOf(0).has('geo')).toBe(false);
    expect(res.appliedFilters).toEqual({});
  });

  const query = (filters: Record<string, string[]>, lastN?: number) =>
    svc().queryDataset(
      'nama_10_gdp',
      filters,
      undefined,
      undefined,
      undefined,
      lastN,
      'EN',
      50,
      createMockContext(),
    );

  it('sends and echoes a filter code without surrounding whitespace', async () => {
    fetchMock.mockResolvedValue(okResponse(oneObservation()));
    const res = await query({ geo: [' DE'] });
    expect(paramsOf(0).getAll('geo')).toEqual(['DE']);
    expect(res.appliedFilters).toEqual({ geo: ['DE'] });
  });

  for (const key of ['time', 'TIME', 'time_period', 'Time_Period']) {
    it(`sends a ${key} filter as a time-dimension filter when no period input is set`, async () => {
      fetchMock.mockResolvedValue(okResponse(oneObservation()));
      const res = await query({ unit: ['CP_MEUR'], [key]: ['2020'] });
      expect(paramsOf(0).getAll(key)).toEqual(['2020']);
      expect(paramsOf(0).has('lastTimePeriod')).toBe(false);
      expect(res.appliedFilters).toEqual({ unit: ['CP_MEUR'], [key]: ['2020'] });
    });
  }

  it('leaves an unknown non-control filter key for Eurostat to judge', async () => {
    fetchMock.mockResolvedValue(okResponse(oneObservation()));
    await query({ precision: ['1'] }, 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(paramsOf(0).getAll('precision')).toEqual(['1']);
  });

  it('drops blank and whitespace-only values, and a dimension left with none (#61)', async () => {
    fetchMock.mockResolvedValue(okResponse(oneObservation()));
    const res = await query({ unit: ['', 'CP_MEUR', '  '], geo: ['', '  '], na_item: [' \t'] }, 1);
    const p = paramsOf(0);
    expect(p.getAll('unit')).toEqual(['CP_MEUR']);
    expect(p.has('geo')).toBe(false);
    expect(p.has('na_item')).toBe(false);
    expect(res.appliedFilters).toEqual({ unit: ['CP_MEUR'] });
  });

  it('does not treat a blank-only geo array as conflicting with geo_level (#61)', async () => {
    fetchMock.mockResolvedValue(okResponse(oneObservation()));
    const res = await svc().queryDataset(
      'nama_10_gdp',
      { geo: ['', '  '] },
      'country',
      undefined,
      undefined,
      1,
      'EN',
      50,
      createMockContext(),
    );
    expect(paramsOf(0).get('geoLevel')).toBe('country');
    expect(paramsOf(0).has('geo')).toBe(false);
    expect(res.appliedFilters).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// queryDataset — filter keys that name a Statistics API control (#62)
// ---------------------------------------------------------------------------

describe('EurostatDataService — queryDataset rejects control-named filter keys (#62)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const query = (filters: Record<string, string[]>) =>
    new EurostatDataService(mockConfig, mockStorage).queryDataset(
      'nama_10_gdp',
      filters,
      undefined,
      undefined,
      undefined,
      1,
      'EN',
      50,
      createMockContext(),
    );

  const DEDICATED = ['lang', 'geo_level', 'since_period', 'until_period', 'last_n_periods'];

  for (const [key, input] of [
    ['lang', 'lang'],
    ['LANG', 'lang'],
    ['Lang', 'lang'],
    ['geoLevel', 'geo_level'],
    ['GEOLEVEL', 'geo_level'],
    ['sinceTimePeriod', 'since_period'],
    ['SINCETIMEPERIOD', 'since_period'],
    ['untilTimePeriod', 'until_period'],
    ['UntilTimePeriod', 'until_period'],
    ['lastTimePeriod', 'last_n_periods'],
    ['LASTTIMEPERIOD', 'last_n_periods'],
    ['lasttimeperiod', 'last_n_periods'],
  ] as const) {
    it(`rejects filters.${key} as invalid_dimension naming ${input}, before any request`, async () => {
      const err = (await query({ unit: ['CP_MEUR'], [key]: ['3'] }).catch((e) => e)) as McpError;
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toMatchObject({ reason: 'invalid_dimension' });
      expect(err.message).toContain(`"${key}"`);
      // Whole hint: `lang` names both the key and its input, so a substring check for the
      // input passes on a hint that never says which input to set.
      expect((err.data as { recovery: { hint: string } }).recovery.hint).toBe(
        `Remove "${key}" from filters and set ${input} instead.`,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }

  for (const key of ['format', 'FORMAT']) {
    it(`rejects filters.${key} as invalid_dimension naming no dedicated input`, async () => {
      const err = (await query({ [key]: ['JSON'] }).catch((e) => e)) as McpError;
      expect(err.data).toMatchObject({ reason: 'invalid_dimension' });
      const hint = (err.data as { recovery: { hint: string } }).recovery.hint;
      expect(hint).toContain(`"${key}"`);
      for (const input of DEDICATED) expect(hint).not.toMatch(new RegExp(`\\b${input}\\b`));
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }

  it('names every control key in one rejection', async () => {
    const err = (await query({ lang: ['FR'], GEOLEVEL: ['nuts1'] }).catch((e) => e)) as McpError;
    expect((err.data as { recovery: { hint: string } }).recovery.hint).toBe(
      'Remove "lang", "GEOLEVEL" from filters and set lang for "lang", geo_level for "GEOLEVEL" instead.',
    );
  });

  it('treats a control key carrying only blank values as unset, not as a rejection', async () => {
    fetchMock.mockResolvedValue(
      okResponse({ ...jsonStat({ geo: ['DE'], time: ['2024'] }), value: { '0': 1 } }),
    );
    const res = await query({ geo: ['DE'], lang: [''], LASTTIMEPERIOD: [] });
    const p = new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams;
    expect(p.getAll('lang')).toEqual(['EN']);
    expect(p.has('LASTTIMEPERIOD')).toBe(false);
    expect(res.appliedFilters).toEqual({ geo: ['DE'] });
  });
});

// ---------------------------------------------------------------------------
// queryDataset — a time filter beside a period input (#70)
// ---------------------------------------------------------------------------

describe('EurostatDataService — queryDataset time filter vs period inputs (#70)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const query = (
    filters: Record<string, string[]>,
    sinceP: string | undefined,
    untilP: string | undefined,
    lastN: number | undefined,
  ) =>
    new EurostatDataService(mockConfig, mockStorage).queryDataset(
      'nama_10_gdp',
      filters,
      undefined,
      sinceP,
      untilP,
      lastN,
      'EN',
      50,
      createMockContext(),
    );

  for (const key of ['time', 'TIME', 'time_period', 'Time_Period']) {
    for (const [input, sinceP, untilP, lastN] of [
      ['since_period', '2020', undefined, undefined],
      ['until_period', undefined, '2022', undefined],
      ['last_n_periods', undefined, undefined, 1],
    ] as const) {
      it(`rejects filters.${key} with ${input} as conflicting_params before any request`, async () => {
        const err = (await query({ geo: ['DE'], [key]: ['2020'] }, sinceP, untilP, lastN).catch(
          (e) => e,
        )) as McpError;
        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.data).toMatchObject({ reason: 'conflicting_params' });
        const hint = (err.data as { recovery: { hint: string } }).recovery.hint;
        expect(hint).toContain(`filters.${key}`);
        expect(hint).toContain(input);
        expect(hint).not.toContain('geo_level');
        expect(fetchMock).not.toHaveBeenCalled();
      });
    }
  }

  it('names both bounds when since_period and until_period are set', async () => {
    const err = (await query({ time: ['2020'] }, '2019', '2021', undefined).catch(
      (e) => e,
    )) as McpError;
    const hint = (err.data as { recovery: { hint: string } }).recovery.hint;
    expect(hint).toContain('since_period');
    expect(hint).toContain('until_period');
  });

  it('treats a blank-only time filter as unset beside last_n_periods', async () => {
    fetchMock.mockResolvedValue(
      okResponse({ ...jsonStat({ geo: ['DE'], time: ['2024'] }), value: { '0': 1 } }),
    );
    await query({ geo: ['DE'], time: ['  '] }, undefined, undefined, 1);
    const p = new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams;
    expect(p.get('lastTimePeriod')).toBe('1');
    expect(p.has('time')).toBe(false);
  });

  it('keeps the period-input rule and its own hint for since_period with last_n_periods', async () => {
    const err = (await query({}, '2020', undefined, 5).catch((e) => e)) as McpError;
    expect(err.data).toMatchObject({ reason: 'conflicting_params' });
    const hint = (err.data as { recovery: { hint: string } }).recovery.hint;
    expect(hint).toMatch(/since_period.*last_n_periods/);
    expect(hint).not.toContain('filters.');
    expect(hint).not.toContain('geo_level');
  });

  it('gives the geo rule a hint naming only geo and geo_level', async () => {
    const err = (await new EurostatDataService(mockConfig, mockStorage)
      .queryDataset(
        'nama_10_gdp',
        { geo: ['DE'] },
        'country',
        undefined,
        undefined,
        1,
        'EN',
        50,
        createMockContext(),
      )
      .catch((e) => e)) as McpError;
    const hint = (err.data as { recovery: { hint: string } }).recovery.hint;
    expect(hint).toMatch(/filters\.geo.*geo_level/);
    expect(hint).not.toMatch(/period/);
  });
});

// ---------------------------------------------------------------------------
// queryDataset — time coverage (fetch-stubbed)
// ---------------------------------------------------------------------------

describe('EurostatDataService — queryDataset time coverage', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const periodAnnotations = {
    annotation: [
      { type: 'OBS_PERIOD_OVERALL_OLDEST', title: '1975' },
      { type: 'OBS_PERIOD_OVERALL_LATEST', title: '2025' },
    ],
  };
  const query = () =>
    new EurostatDataService(mockConfig, mockStorage).queryDataset(
      'xyz',
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      'EN',
      50,
      createMockContext(),
    );

  it('omits both bounds when neither the observations nor the annotations report a period', async () => {
    // No time dimension to derive a period from and no dataset-wide annotations to fall back
    // to. Both bounds previously became '', indistinguishable from a known-empty period.
    fetchMock.mockResolvedValue(okResponse({ ...jsonStat({ geo: ['DE'] }), value: { '0': 42 } }));
    const res = await query();
    expect(res.timeRange).toEqual({});
  });

  it('carries one bound when only the other annotation is present', async () => {
    fetchMock.mockResolvedValue(
      okResponse({
        ...jsonStat({ geo: ['DE'] }),
        value: { '0': 42 },
        extension: { annotation: [{ type: 'OBS_PERIOD_OVERALL_LATEST', title: '2025' }] },
      }),
    );
    const res = await query();
    expect(res.timeRange).toEqual({ end: '2025' });
  });

  it('falls back to the dataset-wide annotations when the result carries no time dimension', async () => {
    fetchMock.mockResolvedValue(
      okResponse({
        ...jsonStat({ geo: ['DE'] }),
        value: { '0': 42 },
        extension: periodAnnotations,
      }),
    );
    const res = await query();
    expect(res.timeRange).toEqual({ start: '1975', end: '2025' });
  });

  it('reports the returned observations period rather than the dataset-wide annotations', async () => {
    fetchMock.mockResolvedValue(
      okResponse({
        ...jsonStat({ geo: ['DE'], time: ['2023', '2024'] }),
        value: { '0': 1, '1': 2 },
        extension: periodAnnotations,
      }),
    );
    const res = await query();
    expect(res.timeRange).toEqual({ start: '2023', end: '2024' });
  });

  it('bounds the period by code, not by the order the time dimension declares its values', async () => {
    // The time category lists 2024 at position 0 and 2010 at the last position. Reading the
    // first and last position occupied would report 2024 – 2010: a start after its own end.
    fetchMock.mockResolvedValue(
      okResponse({
        ...jsonStat({ geo: ['DE'], time: ['2024', '1999', '2010'] }),
        value: { '0': 1, '1': 2, '2': 3 },
        extension: periodAnnotations,
      }),
    );
    const res = await query();
    expect(res.timeRange).toEqual({ start: '1999', end: '2024' });
  });
});

// ---------------------------------------------------------------------------
// queryDataset — row cap applied while decoding (#27)
// ---------------------------------------------------------------------------

describe('EurostatDataService — queryDataset row cap (#27)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const PERIODS = Array.from({ length: 60 }, (_, i) => String(2000 + i));
  const GEOS = Array.from({ length: 100 }, (_, i) => `G${i}`);

  /**
   * 6,000 populated cells — 1,000 past the cap. Dimension order is time-major, so the
   * linear index the decoder walks reaches the last 10 periods only after the cap: any
   * total derived from the decoded rows loses them.
   */
  const oversized = () => {
    const value: Record<string, number | null> = {};
    for (let i = 0; i < PERIODS.length * GEOS.length; i++) value[String(i)] = i;
    value['10'] = null; // inside the cap
    value['5500'] = null; // past it, in period 2055
    return { ...jsonStat({ time: PERIODS, geo: GEOS }), value };
  };

  const query = () =>
    new EurostatDataService(mockConfig, mockStorage).queryDataset(
      'nama_10_gdp',
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      'EN',
      OBS_CAP,
      createMockContext(),
    );

  it('returns at most the cap in observations', async () => {
    fetchMock.mockResolvedValue(okResponse(oversized()));
    const res = await query();
    expect(res.observations).toHaveLength(OBS_CAP);
    expect(OBS_CAP).toBeLessThan(6000);
  });

  it('reports the full match in obsCount, not the number of rows it returned', async () => {
    fetchMock.mockResolvedValue(okResponse(oversized()));
    const res = await query();
    expect(res.obsCount).toBe(6000);
    expect(res.obsCount).not.toBe(res.observations.length);
  });

  it('counts missing observations past the cap', async () => {
    fetchMock.mockResolvedValue(okResponse(oversized()));
    const res = await query();
    // One null inside the cap, one past it — a count taken from the returned rows sees one.
    expect(res.missingObsCount).toBe(2);
  });

  it('reports the period span of the whole match, not of the rows it returned', async () => {
    fetchMock.mockResolvedValue(okResponse(oversized()));
    const res = await query();
    expect(res.timeRange).toEqual({ start: '2000', end: '2059' });
    // The returned rows stop well short of that end — the span is not derived from them.
    const lastRow = res.observations.at(-1);
    expect(lastRow?.dimensions.time?.code).toBe('2049');
  });

  it('leaves a result under the cap whole', async () => {
    const small = {
      ...jsonStat({ time: ['2023', '2024'], geo: ['DE'] }),
      value: { '0': 1, '1': 2 },
    };
    fetchMock.mockResolvedValue(okResponse(small));
    const res = await query();
    expect(res.observations).toHaveLength(2);
    expect(res.obsCount).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// queryDataset — the dataframe row source (#8)
// ---------------------------------------------------------------------------

describe('EurostatDataService — dataframe row source (#8)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const PERIODS = Array.from({ length: 60 }, (_, i) => String(2000 + i));
  const GEOS = Array.from({ length: 100 }, (_, i) => `G${i}`);

  /** 6,000 populated cells — 1,000 past OBS_CAP — with one flagged and one missing cell. */
  const oversized = () => {
    const value: Record<string, number | null> = {};
    for (let i = 0; i < PERIODS.length * GEOS.length; i++) value[String(i)] = i;
    value['10'] = null;
    return {
      ...jsonStat({ time: PERIODS, geo: GEOS }),
      value,
      status: { '3': 'p' },
      extension: { status: { label: { p: 'provisional' } } },
    };
  };

  const query = () =>
    new EurostatDataService(mockConfig, mockStorage).queryDataset(
      'nama_10_gdp',
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      'EN',
      OBS_CAP,
      createMockContext(),
    );

  it('flattens each dimension into a code column and a label column', async () => {
    fetchMock.mockResolvedValue(
      okResponse({
        ...jsonStat({ geo: ['DE'], time: ['2023'] }),
        value: { '0': 4_000_000 },
        status: { '0': 'p' },
        extension: { status: { label: { p: 'provisional' } } },
      }),
    );
    const res = await query();
    const rows = [...res.rows()];
    expect(rows).toEqual([
      {
        geo: 'DE',
        geo_label: 'DE',
        time: '2023',
        time_label: '2023',
        obs_value: 4_000_000,
        obs_flag: 'p',
        obs_flag_label: 'provisional',
        conf_status: null,
        conf_status_label: null,
      },
    ]);
    // Every column is a scalar — a nested {code,label} object cannot be a dataframe column.
    for (const cell of Object.values(rows[0] ?? {})) {
      expect(typeof cell === 'object' && cell !== null).toBe(false);
    }
  });

  it('carries a missing value and an absent flag as nulls, not as omitted keys', async () => {
    fetchMock.mockResolvedValue(
      okResponse({ ...jsonStat({ geo: ['IT'], time: ['2023'] }), value: { '0': null } }),
    );
    const [row] = [...(await query()).rows()];
    expect(row).toMatchObject({ obs_value: null, obs_flag: null, obs_flag_label: null });
    // Declared columns must be present on every row, or the canvas appender sees a ragged table.
    expect(Object.keys(row ?? {})).toEqual(
      observationRowSchema(['geo', 'time']).map((c) => c.name),
    );
  });

  it('fills a dimension the observation does not carry with nulls, not a missing column', () => {
    // Every row must present the full declared column set. A row short of a column makes the
    // table ragged, and the value that lands in the gap is whatever the appender puts there.
    const row = toObservationRow(
      { dimensions: { geo: { code: 'DE', label: 'Germany' } }, value: 7 },
      ['geo', 'time'],
    );
    expect(row).toEqual({
      geo: 'DE',
      geo_label: 'Germany',
      time: null,
      time_label: null,
      obs_value: 7,
      obs_flag: null,
      obs_flag_label: null,
      conf_status: null,
      conf_status_label: null,
    });
  });

  it('reaches every matched cell, including the ones past the inline cap', async () => {
    fetchMock.mockResolvedValue(okResponse(oversized()));
    const res = await query();
    let count = 0;
    let last: ObservationRow | undefined;
    for (const row of res.rows()) {
      count++;
      last = row;
    }
    expect(res.observations).toHaveLength(OBS_CAP);
    expect(count).toBe(res.obsCount);
    expect(count).toBe(6000);
    // The period the capped observation list never reaches.
    expect(last?.time).toBe('2059');
  });

  it('yields rows the inline observations agree with, cell for cell', async () => {
    // The preview and the staged table are the same walk, so the capped observation list is a
    // prefix of the row source. A row source derived separately could drift from it silently.
    fetchMock.mockResolvedValue(okResponse(oversized()));
    const res = await query();
    const iter = res.rows();
    for (const obs of res.observations) {
      const row = iter.next().value as ObservationRow;
      expect(row).toEqual(toObservationRow(obs, res.dimensionsUsed));
    }
    // …and there is more past the prefix.
    expect(iter.next().done).toBe(false);
  });

  it('decodes on demand rather than building the whole match up front', async () => {
    /**
     * Instrumentation, not a stub: the spy delegates to the real generator and only counts
     * what it yields. A `rows()` that materialized its source — `[...this.iterate…]` — would
     * drive the count to the full 6,000 before the caller pulled its first row, which is the
     * million-object allocation the inline cap exists to avoid.
     */
    const proto = EurostatDataService.prototype as unknown as {
      iterateObservations(data: JsonStatResponse): Generator<Observation>;
    };
    const real = proto.iterateObservations;
    let yielded = 0;
    vi.spyOn(proto, 'iterateObservations').mockImplementation(function* (
      this: typeof proto,
      data: JsonStatResponse,
    ) {
      for (const obs of real.call(this, data)) {
        yielded++;
        yield obs;
      }
    });

    fetchMock.mockResolvedValue(okResponse(oversized()));
    const res = await query();

    // The capped decode is itself demand-driven: it stops at the cap, not at cell 6,000.
    expect(yielded).toBe(OBS_CAP);

    const before = yielded;
    const iter = res.rows();
    iter.next();
    iter.next();
    iter.next();
    expect(yielded - before).toBe(3);
    iter.return(undefined);
  });
});

// ---------------------------------------------------------------------------
// queryDataset — the no-results guard (#36)
// ---------------------------------------------------------------------------

/**
 * Verbatim Statistics API responses for `sts_inpr_m` filtered to indic_bt=PRD, nace_r2=B,
 * s_adj=CA, unit=I21, geo=IE: one over 2023-01…2023-06, where Eurostat withholds every
 * cell, and one over 1975-01…1975-06, which predates this series (it starts 1980-01).
 * They differ in exactly the way the guard has to tell apart — the confidential slice
 * sends six `status` entries against an empty `value`, the empty one carries no `status`
 * key at all — and both are captured rather than written by hand, because the `value: {}`
 * that makes this bug possible is the detail a hand-built body would not think to include.
 */
const fixture = (name: string): JsonStatResponse =>
  JSON.parse(
    readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8'),
  ) as JsonStatResponse;

describe('EurostatDataService — no-results guard (#36)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const query = () =>
    new EurostatDataService(mockConfig, mockStorage).queryDataset(
      'sts_inpr_m',
      { indic_bt: ['PRD'], nace_r2: ['B'], s_adj: ['CA'], unit: ['I21'], geo: ['IE'] },
      undefined,
      '2023-01',
      '2023-06',
      undefined,
      'EN',
      50,
      createMockContext(),
    );

  it('returns the observations of a slice whose every cell is confidential', async () => {
    fetchMock.mockResolvedValue(okResponse(fixture('sts-inpr-m-ie-confidential')));
    const res = await query();

    expect(res.obsCount).toBe(6);
    expect(res.missingObsCount).toBe(6);
    expect(res.observations).toHaveLength(6);
    expect(res.timeRange).toEqual({ start: '2023-01', end: '2023-06' });
    for (const obs of res.observations) {
      expect(obs.value).toBeNull();
      expect(obs.confStatus).toEqual({ code: 'C', label: 'confidential' });
      expect(obs.status).toBeUndefined();
      expect(obs.dimensions.geo).toEqual({ code: 'IE', label: 'Ireland' });
    }
    expect(res.observations.map((o) => o.dimensions.time?.code)).toEqual([
      '2023-01',
      '2023-02',
      '2023-03',
      '2023-04',
      '2023-05',
      '2023-06',
    ]);
  });

  it('stages the same six cells as dataframe rows', async () => {
    fetchMock.mockResolvedValue(okResponse(fixture('sts-inpr-m-ie-confidential')));
    const rows = [...(await query()).rows()];
    expect(rows).toHaveLength(6);
    expect(rows[0]).toMatchObject({
      geo: 'IE',
      time: '2023-01',
      obs_value: null,
      obs_flag: null,
      conf_status: 'C',
      conf_status_label: 'confidential',
    });
  });

  it('still rejects a slice that matched no cell at all', async () => {
    // The 1975 range predates this series: Eurostat answers 200 with no error, an empty
    // `value` and no `status` map. Nothing was withheld here — there is nothing to return.
    fetchMock.mockResolvedValue(okResponse(fixture('sts-inpr-m-ie-empty')));
    await expect(
      new EurostatDataService(mockConfig, mockStorage).queryDataset(
        'sts_inpr_m',
        { indic_bt: ['PRD'], nace_r2: ['B'], s_adj: ['CA'], unit: ['I21'], geo: ['IE'] },
        undefined,
        '1975-01',
        '1975-06',
        undefined,
        'EN',
        50,
        createMockContext(),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_results', datasetCode: 'sts_inpr_m' },
    });
  });
});

// ---------------------------------------------------------------------------
// fetchJson — live error classification (fetch-stubbed, exercises the catch-block choke point)
// ---------------------------------------------------------------------------

describe('EurostatDataService — fetchJson error classification', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const query = (dataset: string, filters: Record<string, string[]>) =>
    new EurostatDataService(mockConfig, mockStorage).queryDataset(
      dataset,
      filters,
      undefined,
      undefined,
      undefined,
      1,
      'EN',
      50,
      createMockContext(),
    );

  it('maps a live HTTP 400 (Eurostat id 150) to invalid_dimension with the ValidationError code', async () => {
    // The full live path: fetchWithTimeout throws a FetchHttpError McpError for the 400 BEFORE
    // the body is parsed — the fix re-parses the captured body and classifies it.
    fetchMock.mockResolvedValue(
      errorResponse(
        400,
        '{ "error": [{"status": 400,"id": 150,"label": "INVALID_QUERY_DIMENSION: Dimension \\"ZZZZ\\" is not defined"}]}',
      ),
    );
    await expect(query('nama_10_gdp', { zzzz: ['x'] })).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_dimension' },
    });
    // ValidationError is non-transient — no retry storm.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('maps a live HTTP 404 (Eurostat id 100) to not_found via the same choke point', async () => {
    fetchMock.mockResolvedValue(
      errorResponse(
        404,
        '{ "error": [{"status": 404,"id": 100,"label": "ERR_NOT_FOUND_4: XYZ is not available for dissemination."}]}',
      ),
    );
    await expect(query('XYZ', {})).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'not_found' },
    });
  });

  it('maps HTTP-200 id 100 to no_results without claiming the dataset is absent (#37)', async () => {
    fetchMock.mockResolvedValue(
      okResponse({ error: [{ status: 200, id: 100, label: 'NO_RESULTS' }] }),
    );
    await expect(query('nama_10_gdp', { geo: ['ZZ'] })).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_results' },
      message: expect.not.stringContaining('Dataset not found'),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  /**
   * Eurostat's 413 refusals on the live path, sent once each: the server never resends
   * one itself, though it declares the asynchronous one retryable to the caller, so the
   * error reaches the caller as classified, with no retry count added. Bodies verbatim
   * from live HTTP-413 replies (2026-11-15). The clock is faked so a resend shows as
   * extra requests rather than a slow test.
   */
  describe('a 413 refusal, on one request (#106)', () => {
    const ASYNCHRONOUS_RESPONSE =
      '{ "error": [{"status": 413,"id": 413,"label": "ASYNCHRONOUS_RESPONSE. Your request will be treated asynchronously. Please try again later."}]}';
    const URL_SENT =
      'https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/sts_inpr_m?format=JSON&lang=EN&nace_r2=C1052&lastTimePeriod=1';
    const PREPARING =
      'Eurostat is preparing the extraction for this query in the background and has not served it yet (ASYNCHRONOUS_RESPONSE. Your request will be treated asynchronously. Please try again later.).';

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const refusal = async (): Promise<McpError> => {
      const outcome = query('sts_inpr_m', { nace_r2: ['C1052'] }).then(
        () => expect.unreachable('expected the query to fail'),
        (error: unknown) => error as McpError,
      );
      await vi.advanceTimersByTimeAsync(60_000);
      return outcome;
    };

    it('answers a live HTTP-413 ASYNCHRONOUS_RESPONSE as a retryable async_response', async () => {
      fetchMock.mockImplementation(async () => errorResponse(413, ASYNCHRONOUS_RESPONSE));
      const err = await refusal();
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.message).toBe(PREPARING);
      expect(err.data).toEqual({ reason: 'async_response', url: URL_SENT, retryable: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('answers the HTTP-200 warning form the same way', async () => {
      fetchMock.mockImplementation(async () =>
        okResponse({
          warning: {
            status: 413,
            label:
              'ASYNCHRONOUS_RESPONSE. Your request will be treated asynchronously. Please try again later.',
          },
        }),
      );
      const err = await refusal();
      expect(err.message).toBe(PREPARING);
      expect(err.data).toEqual({ reason: 'async_response', url: URL_SENT, retryable: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('stops at the refusal on a retry: a 503, then ASYNCHRONOUS_RESPONSE, is two requests', async () => {
      fetchMock
        .mockImplementationOnce(
          async () =>
            new Response('Service Unavailable', { status: 503, statusText: 'Service Unavailable' }),
        )
        .mockImplementation(async () => errorResponse(413, ASYNCHRONOUS_RESPONSE));
      const err = await refusal();
      expect(err.message).toBe(PREPARING);
      expect(err.data).toEqual({ reason: 'async_response', url: URL_SENT, retryable: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('answers a live HTTP-413 EXTRACTION_TOO_BIG as a non-retryable extraction_too_big', async () => {
      fetchMock.mockImplementation(async () => errorResponse(413, EXTRACTION_TOO_BIG));
      const err = await refusal();
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.message).toBe(
        'Eurostat refused the query as too large to serve (EXTRACTION_TOO_BIG: The requested extraction is too big, estimated 5821200 rows, max authorised is 5000000, please change your filters to reduce the extraction size). Add dimension filters or a narrower period range to reduce the result size, then retry.',
      );
      expect(err.data).toEqual({ reason: 'extraction_too_big', url: URL_SENT, retryable: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it('rethrows the raw HTTP error when a truncated error body is not valid JSON', async () => {
    // Bodies over the 500-byte cap arrive truncated and fail JSON.parse — must degrade, not crash.
    fetchMock.mockResolvedValue(errorResponse(400, `${'x'.repeat(600)}…`));
    await expect(query('nama_10_gdp', { zzzz: ['x'] })).rejects.toMatchObject({
      data: { errorSource: 'FetchHttpError' },
    });
  });
});

// ---------------------------------------------------------------------------
// An unavailable Statistics API — the observation fetch behind queryDataset (#71)
// ---------------------------------------------------------------------------

describe('EurostatDataService — an unavailable Statistics API (#71)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const query = (ctx = createMockContext()) =>
    new EurostatDataService(mockConfig, mockStorage).queryDataset(
      'nama_10_gdp',
      { geo: ['DE'] },
      undefined,
      undefined,
      undefined,
      1,
      'EN',
      50,
      ctx,
    );
  const answering = (status: number, body: string, statusText = 'Service Unavailable') =>
    new Response(body, { status, statusText });

  /** Settle past the 1 s / 2 s / 4 s backoff (plus jitter) without waiting it out. */
  async function settle<T>(run: Promise<T>): Promise<T | McpError> {
    const outcome = run.then(
      (value) => value,
      (error: unknown) => error as McpError,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    return outcome;
  }

  it('fails as a retryable upstream_fault once every attempt answered a plain-text 503', async () => {
    fetchMock.mockImplementation(async () => answering(503, 'Service Unavailable'));
    const err = (await settle(query())) as McpError;
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({
      reason: 'upstream_fault',
      retryable: true,
      status: 503,
      datasetCode: 'nama_10_gdp',
    });
    expect(err.message).toContain('Statistics API');
    expect(err.message).toContain('HTTP 503');
    expect(err.message).toContain('"nama_10_gdp"');
    expect(err.message).toContain('failed after 4 attempts');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['an HTML 502 page', 502, '<!DOCTYPE html><html><body>Bad Gateway</body></html>'],
    ['a 504 gateway timeout', 504, 'Gateway Timeout'],
    [
      'a 500 whose JSON error body names no failure this server models',
      500,
      '{"error":[{"status":500,"id":0,"label":"Internal error"}]}',
    ],
  ])('classifies %s on every attempt the same way', async (_label, status, body) => {
    fetchMock.mockImplementation(async () => answering(status, body, 'Upstream Error'));
    const err = (await settle(query())) as McpError;
    expect(err.data).toMatchObject({ reason: 'upstream_fault', retryable: true, status });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('classifies a host that cannot be reached on any attempt as a retryable upstream_fault', async () => {
    fetchMock.mockImplementation(async () => {
      throw new TypeError('fetch failed');
    });
    const err = (await settle(query())) as McpError;
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_fault', retryable: true });
    expect(err.message).toContain('could not be reached');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('marks a 501 not retryable, on one attempt', async () => {
    fetchMock.mockImplementation(async () => answering(501, 'Not Implemented', 'Not Implemented'));
    const err = (await settle(query())) as McpError;
    expect(err.data).toMatchObject({ reason: 'upstream_fault', retryable: false, status: 501 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('preserves an unreadable error body as an HTTP failure', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError('connection closed'));
            },
          }),
          { status: 503 },
        ),
    );
    const err = (await settle(query())) as McpError;
    expect(err.data).toMatchObject({ reason: 'upstream_fault', retryable: true, status: 503 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each([
    [403, 1, false],
    [422, 1, false],
    [429, 4, true],
    [408, 4, true],
  ])('classifies HTTP %i with an unmodeled error array', async (status, attempts, retryable) => {
    fetchMock.mockImplementation(async () =>
      Response.json({ error: [{ status, id: status, label: 'Unmodeled' }] }, { status }),
    );
    const err = (await settle(query())) as McpError;
    expect(fetchMock).toHaveBeenCalledTimes(attempts);
    expect(err.data).toMatchObject({ reason: 'upstream_fault', status, retryable });
    expect(err.message).toContain(`HTTP ${status}`);
  });

  it('uses the application status for an unmodeled error array delivered on HTTP 200', async () => {
    fetchMock.mockImplementation(async () =>
      Response.json({ error: [{ status: 403, id: 403, label: 'Unmodeled' }] }),
    );
    const err = (await settle(query())) as McpError;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(err.data).toMatchObject({ reason: 'upstream_fault', status: 403, retryable: false });
    expect(err.message).toContain('Eurostat API error 403');
  });

  it('answers when the API recovers inside the retry budget', async () => {
    fetchMock
      .mockImplementationOnce(async () => answering(503, 'Service Unavailable'))
      .mockImplementationOnce(async () => answering(503, 'Service Unavailable'))
      .mockImplementation(async () =>
        okResponse(
          buildJsonStat([{ code: 'DE', label: 'Germany' }], [{ code: '2024', label: '2024' }], {
            0: 4305.3,
          }),
        ),
      );
    const result = (await settle(query())) as Awaited<ReturnType<typeof query>>;
    expect(result.obsCount).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps a modeled refusal on a 5xx body as that refusal, on one attempt', async () => {
    // A body naming a failure this server models wins over the HTTP status it arrived on.
    fetchMock.mockImplementation(async () =>
      answering(
        500,
        '{"error":[{"status":400,"id":150,"label":"INVALID_QUERY_DIMENSION: Dimension \\"ZZZZ\\" is not defined"}]}',
      ),
    );
    const err = (await settle(query())) as McpError;
    expect(err.data).toMatchObject({ reason: 'invalid_dimension' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('leaves an HTML page answered on HTTP 200 reasonless, after the retries (characterization)', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response('<!DOCTYPE html><html><body>Maintenance</body></html>', { status: 200 }),
    );
    const err = (await settle(query())) as McpError;
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.message).toContain('returned HTML instead of JSON');
    expect((err.data as { reason?: string; retryable?: boolean } | undefined)?.reason).toBe(
      undefined,
    );
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('leaves a cancelled query that saw a 503 as the caller’s outcome, not an outage (characterization)', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation(async () => {
      controller.abort();
      return answering(503, 'Service Unavailable');
    });
    const err = (await settle(query(createMockContext({ signal: controller.signal })))) as McpError;
    expect((err.data as { reason?: string } | undefined)?.reason).not.toBe('upstream_fault');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Period rejections — Eurostat's own refusals of a period literal (#47)
// ---------------------------------------------------------------------------

describe('EurostatDataService — operation deadlines (#72)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const routes = ['statistics', 'structure'] as const;
  const read = (route: (typeof routes)[number], signal?: AbortSignal) => {
    const service = new EurostatDataService(mockConfig, mockStorage);
    const ctx = createMockContext(signal ? { signal } : {});
    return route === 'statistics'
      ? service.queryDataset('nama_10_gdp', {}, undefined, undefined, undefined, 1, 'EN', 50, ctx)
      : service.getDimensionOrder('earn_ses_annual', ctx);
  };
  const success = (route: (typeof routes)[number]) =>
    route === 'statistics'
      ? Response.json(
          buildJsonStat([{ code: 'DE', label: 'Germany' }], [{ code: '2024', label: '2024' }], {
            0: 42,
          }),
        )
      : new Response(sdmxDataStructureXml());

  it('expires a structure read at the deadline its caller passes, on one attempt', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(
      (_input: string | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          }),
        ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const outcome = new EurostatDataService(mockConfig, mockStorage)
      .getDimensionOrder('earn_ses_annual', createMockContext(), 5_000)
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(await outcome).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', deadlineMs: 5_000 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(routes)('expires during the initial %s request without retrying', async (route) => {
    vi.useFakeTimers();
    const requests: Request[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string | URL | Request, init?: RequestInit) => {
        const request = new Request(url, init);
        requests.push(request);
        return new Promise<Response>((_resolve, reject) =>
          request.signal.addEventListener('abort', () => reject(request.signal.reason), {
            once: true,
          }),
        );
      }),
    );
    const outcome = read(route).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(await outcome).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', deadlineMs: 30_000 },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.signal.aborted).toBe(true);
  });

  it.each(routes.flatMap((route) => [false, true].map((retryAfter) => ({ route, retryAfter }))))(
    'expires during $route backoff (Retry-After=$retryAfter)',
    async ({ route, retryAfter }) => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const fetchMock = vi.fn(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, retryAfter ? 28_000 : 29_000));
        return new Response('Unavailable', {
          status: retryAfter ? 429 : 503,
          headers: retryAfter ? { 'Retry-After': '2' } : {},
        });
      });
      vi.stubGlobal('fetch', fetchMock);
      const outcome = read(route).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(30_001);
      expect(await outcome).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'retry_deadline_exceeded' },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each(routes)('rescues a %s 429 before the shared deadline', async (route) => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('Limited', { status: 429, headers: { 'Retry-After': '1' } }),
      )
      .mockImplementationOnce(async () => success(route));
    vi.stubGlobal('fetch', fetchMock);
    const outcome = read(route);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(await outcome).toMatchObject(
      route === 'structure' ? EARN_SES_ANNUAL_DIMENSIONS : { obsCount: 1 },
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('lets a cancelled metadata waiter leave while the detached 120-second dataflow load expires', async () => {
    vi.useFakeTimers();
    const requests: Request[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const request = new Request(url, init);
        requests.push(request);
        if (request.url.includes('/contentconstraint/')) return new Response(SDMX_CONSTRAINT_XML);
        return new Response(
          new ReadableStream({
            start(controller) {
              request.signal.addEventListener(
                'abort',
                () => controller.error(request.signal.reason),
                { once: true },
              );
            },
          }),
        );
      }),
    );
    const service = new EurostatDataService(mockConfig, mockStorage);
    const controller = new AbortController();
    const cancelled = service
      .getDatasetInfo('nama_10_gdp', createMockContext({ signal: controller.signal }))
      .catch((error: unknown) => error);
    let settled = false;
    const shared = service
      .getDatasetInfo('nama_10_gdp', createMockContext())
      .catch((error: unknown) => error)
      .then((value) => {
        settled = true;
        return value;
      });
    controller.abort();
    expect(await cancelled).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    await vi.advanceTimersByTimeAsync(30_001);
    expect(settled).toBe(false);
    expect(requests.find((request) => request.url.includes('/dataflow/'))?.signal.aborted).toBe(
      false,
    );
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await shared).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', deadlineMs: 120_000 },
    });
    expect(requests).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds a retry and its body by the original 30-second allowance', async () => {
    vi.useFakeTimers();
    const requests: Request[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const request = new Request(url, init);
      requests.push(request);
      if (requests.length === 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 20_000));
        return new Response('Unavailable', { status: 503 });
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            request.signal.addEventListener(
              'abort',
              () => controller.error(request.signal.reason),
              { once: true },
            );
          },
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    let outcome: unknown;
    const run = new EurostatDataService(mockConfig, mockStorage)
      .queryDataset(
        'nama_10_gdp',
        {},
        undefined,
        undefined,
        undefined,
        1,
        'EN',
        50,
        createMockContext(),
      )
      .then(
        (value) => {
          outcome = value;
        },
        (error: unknown) => {
          outcome = error;
        },
      );
    await vi.advanceTimersByTimeAsync(30_001);
    const atDeadline = outcome;
    await vi.advanceTimersByTimeAsync(150_000);
    await run;
    expect(atDeadline).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', deadlineMs: 30_000 },
    });
    expect(requests).toHaveLength(2);
    expect(requests[1]?.signal.aborted).toBe(true);
  });
});

describe('EurostatDataService — a Statistics API query that outlasts its deadline (#98)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** The issue's step-2 query: a cold Comext slice Eurostat takes longer than 30 s to prepare. */
  const query = (ctx = createMockContext()) =>
    new EurostatDataService(mockConfig, mockStorage).queryDataset(
      'DS-045409',
      { freq: ['M'], flow: ['2'], product: ['2204'], indicators: ['VALUE_IN_EUROS'] },
      undefined,
      '2025-01',
      undefined,
      undefined,
      'EN',
      25,
      ctx,
    );

  /** A request that never answers: it settles only when its signal aborts. */
  const silent = (_input: unknown, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) =>
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }),
    );
  /** A 200 whose headers arrive at once and whose body never ends until the signal aborts. */
  const stalledBody = (_input: unknown, init?: RequestInit) =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"version":"2.0","class":"dataset"'));
            init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
              once: true,
            });
          },
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
    );

  const settled = async (ctx = createMockContext()) => {
    const outcome = query(ctx).then(
      () => undefined,
      (error: unknown) => error as McpError,
    );
    await vi.advanceTimersByTimeAsync(30_001);
    return outcome;
  };

  it('names the Statistics API, the dataset and the deadline, and says no headers arrived', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(silent);
    vi.stubGlobal('fetch', fetchMock);
    const error = await settled();
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      message:
        'Eurostat\'s Statistics API did not complete a query of dataset "DS-045409" within its 30,000 ms deadline (1 attempt).',
      data: {
        reason: 'retry_deadline_exceeded',
        datasetCode: 'DS-045409',
        deadlineMs: 30_000,
        retryAttempts: 1,
        headersReceived: false,
      },
    });
    expect(error?.message).not.toContain('fetchJsonStat');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('says the headers arrived when the deadline cuts a body still streaming', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(stalledBody));
    const error = await settled();
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', headersReceived: true },
    });
  });

  it('says the headers arrived when an answered 503 is followed by a backoff the deadline cuts', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const fetchMock = vi.fn(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 29_000));
      return new Response('Unavailable', { status: 503 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const error = await settled();
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', headersReceived: true },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reads the latest attempt: a 503 answered, then a retry that never answers, has no headers', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('Unavailable', { status: 503 }))
      .mockImplementation(silent);
    vi.stubGlobal('fetch', fetchMock);
    const error = await settled();
    expect(error).toMatchObject({
      data: { reason: 'retry_deadline_exceeded', headersReceived: false, retryAttempts: 2 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('leaves a cancelled query as the caller’s cancellation, not a deadline', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(silent));
    const controller = new AbortController();
    const outcome = query(createMockContext({ signal: controller.signal })).then(
      () => undefined,
      (error: unknown) => error as McpError,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await outcome;
    expect(error?.code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(error?.data?.reason).toBeUndefined();
  });

  /**
   * The runtime's own fetch against a loopback Comext host, so header arrival is the real
   * one. Only the timers are faked: each case waits for the exchange to reach the state it
   * needs, then moves the clock past the deadline.
   */
  describe('on a loopback upstream', () => {
    let server: Server;
    let onRequest: (response: ServerResponse) => void;
    let requestSeen: Promise<void>;

    beforeEach(async () => {
      let seen: () => void = () => {};
      requestSeen = new Promise<void>((resolve) => {
        seen = resolve;
      });
      server = createServer((_request, response) => {
        seen();
        onRequest(response);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const config = serverConfig.getServerConfig();
      vi.spyOn(serverConfig, 'getServerConfig').mockReturnValue({
        ...config,
        comextBaseUrl: `http://127.0.0.1:${port}/eurostat/api/comext/dissemination`,
      });
    });
    afterEach(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('reports no headers from a host that accepts the connection and never answers', async () => {
      onRequest = () => {};
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const outcome = query().then(
        () => undefined,
        (error: unknown) => error as McpError,
      );
      await requestSeen;
      await vi.advanceTimersByTimeAsync(30_001);
      expect(await outcome).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'retry_deadline_exceeded', headersReceived: false, retryAttempts: 1 },
      });
    });

    it('reports headers from a host that sends them, then stalls the body', async () => {
      onRequest = (response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write('{"version":"2.0"');
      };
      const realFetch = globalThis.fetch;
      let headersIn: Promise<unknown> = Promise.resolve();
      vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
        const pending = realFetch(input, init);
        headersIn = pending.catch(() => undefined);
        return pending;
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const outcome = query().then(
        () => undefined,
        (error: unknown) => error as McpError,
      );
      await requestSeen;
      await headersIn;
      await vi.advanceTimersByTimeAsync(30_001);
      expect(await outcome).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'retry_deadline_exceeded', headersReceived: true },
      });
    });
  });
});

describe("EurostatDataService — Eurostat's period rejections map to invalid_period (#47)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const query = (sinceP?: string, untilP?: string) =>
    new EurostatDataService(mockConfig, mockStorage).queryDataset(
      'une_rt_m',
      { geo: ['DE'] },
      undefined,
      sinceP,
      untilP,
      undefined,
      'EN',
      50,
      createMockContext(),
    );

  for (const [label, body, sinceP, untilP] of [
    [
      "a 400 naming 'sinceTimePeriod'",
      '{"error":[{"status":400,"id":400,"label":"Invalid value for \'sinceTimePeriod\' parameter."}]}',
      '2020-13',
      undefined,
    ],
    [
      "a 400 naming 'untilTimePeriod'",
      '{"error":[{"status":400,"id":400,"label":"Invalid value for \'untilTimePeriod\' parameter."}]}',
      undefined,
      '2020-Q9',
    ],
    [
      'a 400 carrying error id 140',
      '{"error":[{"status":400,"id":140,"label":"TIME_PERIOD_FILTER_SPEC_INVALID: Impossible to apply time dimension filtering"}]}',
      '2020-1',
      undefined,
    ],
  ] as const) {
    it(`maps ${label} to invalid_period with the ValidationError code, in one attempt`, async () => {
      fetchMock.mockResolvedValue(errorResponse(400, body));
      await expect(query(sinceP, untilP)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_period' },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  }

  it('still maps a 400 that is about something else to conflicting_params', async () => {
    fetchMock.mockResolvedValue(
      errorResponse(
        400,
        '{"error":[{"status":400,"id":400,"label":"Invalid value for \'lang\' parameter."}]}',
      ),
    );
    await expect(query()).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'conflicting_params' },
    });
  });

  for (const param of ['sinceTimePeriod', 'untilTimePeriod']) {
    it(`maps Eurostat's "cannot be set at the same time" refusal naming '${param}' to conflicting_params (#70)`, async () => {
      // Two time-dimension filters reach Eurostat untouched; its refusal names the
      // period parameters too, which is not a malformed period.
      fetchMock.mockResolvedValue(
        errorResponse(
          400,
          JSON.stringify({
            error: [
              {
                status: 400,
                id: 400,
                label: `'TIME' parameter, 'TIME_PERIOD' parameter, 'lastTimePeriod' parameter and '${param}' parameter cannot be set at the same time. Please choose one or the other.`,
              },
            ],
          }),
        ),
      );
      const err = (await new EurostatDataService(mockConfig, mockStorage)
        .queryDataset(
          'nama_10_gdp',
          { time: ['2020'], time_period: ['2021'] },
          undefined,
          undefined,
          undefined,
          undefined,
          'EN',
          50,
          createMockContext(),
        )
        .catch((e) => e)) as McpError;
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data).toMatchObject({ reason: 'conflicting_params' });
      const hint = (err.data as { recovery: { hint: string } }).recovery.hint;
      expect(hint).toMatch(/one time selection/);
      expect(hint).not.toContain('geo_level');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  }

  it("leaves Eurostat's geo/geoLevel refusal to the generic conflicting_params, without the time hint", async () => {
    // The same "cannot be set at the same time" wording, about geography rather than time.
    fetchMock.mockResolvedValue(
      errorResponse(
        400,
        JSON.stringify({
          error: [
            {
              status: 400,
              id: 400,
              label:
                "'geo' parameter and 'geoLevel' parameter cannot be set at the same time. Please choose one or the other.",
            },
          ],
        }),
      ),
    );
    const err = (await query().catch((e) => e)) as McpError;
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data).toMatchObject({ reason: 'conflicting_params' });
    // No service hint: the tool's generic conflicting_params recovery applies.
    expect((err.data as { recovery?: unknown }).recovery).toBeUndefined();
    expect(err.message).toContain("'geo' parameter and 'geoLevel' parameter");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps id 150 as invalid_dimension ahead of the period check', async () => {
    fetchMock.mockResolvedValue(
      errorResponse(
        400,
        '{"error":[{"status":400,"id":150,"label":"INVALID_QUERY_DIMENSION: Dimension \\"ZZZZ\\" is not defined"}]}',
      ),
    );
    await expect(query('2020')).rejects.toMatchObject({ data: { reason: 'invalid_dimension' } });
  });
});

// ---------------------------------------------------------------------------
// Sent filter values against the reply's category index (#48, #52)
// ---------------------------------------------------------------------------

describe('findUnmatchedValues', () => {
  const reply = (index: Record<string, Record<string, number>>): JsonStatResponse => ({
    id: Object.keys(index),
    size: Object.values(index).map((codes) => Object.keys(codes).length),
    dimension: Object.fromEntries(
      Object.entries(index).map(([dim, codes]) => [dim, { category: { index: codes } }]),
    ),
  });

  it('returns nothing when every sent value is in the index', () => {
    expect(findUnmatchedValues({ geo: ['DE', 'FR'] }, reply({ geo: { DE: 0, FR: 1 } }))).toBe(
      undefined,
    );
  });

  it('names a value dropped beside a matched one, which leaves size at 1', () => {
    expect(findUnmatchedValues({ geo: ['DE', 'XX'] }, reply({ geo: { DE: 0 } }))).toEqual({
      geo: ['XX'],
    });
  });

  it('compares case-insensitively and reports values as sent', () => {
    expect(findUnmatchedValues({ geo: ['de', 'xx'] }, reply({ geo: { DE: 0 } }))).toEqual({
      geo: ['xx'],
    });
  });

  it('lists every dimension that dropped a value, in the order sent', () => {
    expect(
      findUnmatchedValues(
        { age: ['TOTAL', 'ZZZ'], geo: ['XX'], unit: ['PC_ACT'] },
        reply({ age: { TOTAL: 0 }, geo: {}, unit: { PC_ACT: 0 } }),
      ),
    ).toEqual({ age: ['ZZZ'], geo: ['XX'] });
  });

  it('reports a repeated unmatched value once', () => {
    expect(findUnmatchedValues({ geo: ['XX', 'XX'] }, reply({ geo: {} }))).toEqual({
      geo: ['XX'],
    });
  });

  it('does not guess about a filtered dimension the reply does not describe', () => {
    expect(findUnmatchedValues({ geo: ['XX'] }, reply({ unit: { PC_ACT: 0 } }))).toBeUndefined();
  });

  it('matches an upper-case filter key to its dimension and reports it under the key as sent (#54)', () => {
    expect(findUnmatchedValues({ GEO: ['DE', 'XX'] }, reply({ geo: { DE: 0 } }))).toEqual({
      GEO: ['XX'],
    });
    expect(findUnmatchedValues({ Geo: ['de'] }, reply({ geo: { DE: 0 } }))).toBeUndefined();
  });
});

describe('EurostatDataService — no_results diagnosis from the envelope (#48)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const DE = { unit: ['PC_ACT'], s_adj: ['SA'], age: ['TOTAL'], sex: ['T'] };

  const emptyMatch = async (
    name: string,
    filters: Record<string, string[]>,
    period: { lastN?: number; sinceP?: string; untilP?: string } = {},
  ): Promise<Record<string, unknown>> => {
    fetchMock.mockResolvedValueOnce(okResponse(fixture(name)));
    const err = await new EurostatDataService(mockConfig, mockStorage)
      .queryDataset(
        'une_rt_m',
        filters,
        undefined,
        period.sinceP,
        period.untilP,
        period.lastN,
        'EN',
        50,
        createMockContext(),
      )
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: JsonRpcErrorCode.NotFound, data: { reason: 'no_results' } });
    return (err as McpError).data as Record<string, unknown>;
  };

  it('names the unmatched value when it is the only one sent (size 0)', async () => {
    const data = await emptyMatch('une-rt-m-geo-xx-last1', { geo: ['XX'] }, { lastN: 1 });
    expect(data.unmatchedValues).toEqual({ geo: ['XX'] });
    expect(data).not.toHaveProperty('matchedPeriods');
    expect(data).not.toHaveProperty('emptyRange');
  });

  it('names an unmatched value beside a matched one, plus the valueless periods', async () => {
    const data = await emptyMatch(
      'une-rt-m-geo-de-xx-last1',
      { geo: ['DE', 'XX'], ...DE },
      { lastN: 1 },
    );
    expect(data.unmatchedValues).toEqual({ geo: ['XX'] });
    expect(data.matchedPeriods).toEqual(['2026-08']);
  });

  it('lists two unmatched dimensions', async () => {
    const data = await emptyMatch(
      'une-rt-m-geo-xx-age-zzz-last1',
      { geo: ['XX'], age: ['ZZZ'] },
      { lastN: 1 },
    );
    expect(data.unmatchedValues).toEqual({ geo: ['XX'], age: ['ZZZ'] });
  });

  it('diagnoses an unmatched non-geo code the same way', async () => {
    const data = await emptyMatch(
      'une-rt-m-unit-fake-last1',
      { geo: ['DE'], unit: ['QQQ_FAKE'] },
      { lastN: 1 },
    );
    expect(data.unmatchedValues).toEqual({ unit: ['QQQ_FAKE'] });
  });

  it('does not report a lowercase valid code as unmatched', async () => {
    const data = await emptyMatch(
      'une-rt-m-geo-de-lower-last1',
      { geo: ['de'], ...DE },
      { lastN: 1 },
    );
    expect(data).not.toHaveProperty('unmatchedValues');
    expect(data.matchedPeriods).toEqual(['2026-08']);
  });

  it('reports a period range outside coverage with the dataset-wide bounds', async () => {
    fetchMock.mockResolvedValueOnce(okResponse(fixture('nama-10-gdp-de-since-2030')));
    const err = await new EurostatDataService(mockConfig, mockStorage)
      .queryDataset(
        'nama_10_gdp',
        { unit: ['CP_MEUR'], na_item: ['B1GQ'], geo: ['DE'] },
        undefined,
        '2030',
        undefined,
        undefined,
        'EN',
        50,
        createMockContext(),
      )
      .catch((e: unknown) => e);
    expect((err as McpError).data).toMatchObject({
      reason: 'no_results',
      emptyRange: { kind: 'outside_coverage', coverage: { oldest: '1975', latest: '2025' } },
    });
    expect((err as McpError).data).not.toHaveProperty('matchedPeriods');
    expect((err as McpError).data).not.toHaveProperty('unmatchedValues');
  });

  it('lists the matched periods of a past range that carries no value for the slice', async () => {
    fetchMock.mockResolvedValueOnce(okResponse(fixture('nama-10-gdp-de-until-1980')));
    const err = await new EurostatDataService(mockConfig, mockStorage)
      .queryDataset(
        'nama_10_gdp',
        { unit: ['CP_MEUR'], na_item: ['B1GQ'], geo: ['DE'] },
        undefined,
        undefined,
        '1980',
        undefined,
        'EN',
        50,
        createMockContext(),
      )
      .catch((e: unknown) => e);
    expect((err as McpError).data).toMatchObject({
      matchedPeriods: ['1975', '1976', '1977', '1978', '1979', '1980'],
    });
  });

  it('still returns the six observations of the all-confidential slice (#36)', async () => {
    fetchMock.mockResolvedValueOnce(okResponse(fixture('sts-inpr-m-ie-confidential')));
    const res = await new EurostatDataService(mockConfig, mockStorage).queryDataset(
      'sts_inpr_m',
      { indic_bt: ['PRD'], nace_r2: ['B'], s_adj: ['CA'], unit: ['I21'], geo: ['IE'] },
      undefined,
      '2023-01',
      '2023-06',
      undefined,
      'EN',
      50,
      createMockContext(),
    );
    expect(res.obsCount).toBe(6);
    expect(res).not.toHaveProperty('unmatchedValues');
  });
});

describe('EurostatDataService — selected period membership (#79)', () => {
  afterEach(() => vi.unstubAllGlobals());

  const run = (data: JsonStatResponse, lastN: number | false = 6) => {
    const fetchMock = vi.fn(async () => okResponse(data));
    vi.stubGlobal('fetch', fetchMock);
    return new EurostatDataService(mockConfig, mockStorage)
      .queryDataset(
        'DS-test',
        {},
        undefined,
        undefined,
        undefined,
        lastN || undefined,
        'EN',
        1,
        createMockContext(),
      )
      .then((result) => ({ result, fetchMock }));
  };
  const partial = (): JsonStatResponse => ({
    ...jsonStat({
      time: ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026'],
      geo: ['DE', 'FR'],
    }),
    value: { '0': 12, '3': null, '4': 'KG', '6': ':C', '99': 9 },
    status: { '8': 'C', '0': 'p', '-1': 'C' },
  });

  it('characterizes complete totals, numeric period bounds and lazy rows behind a one-row preview', async () => {
    const { result, fetchMock } = await run(partial());
    expect(result.obsCount).toBe(5);
    expect(result.missingObsCount).toBe(4);
    expect(result.timeRange).toEqual({ start: '2026-01', end: '2026-05' });
    expect(result.observations).toHaveLength(1);
    expect([...result.rows()].map((row) => row.time)).toEqual([
      '2026-01',
      '2026-02',
      '2026-03',
      '2026-04',
      '2026-05',
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports only unpopulated selected positions beyond the full membership, including mixed frequency', async () => {
    const { result } = await run(partial());
    expect(result).toHaveProperty('unpopulatedPeriods', ['2026']);
  });

  it('does not attach a last-N diagnosis to a ranged or fully populated query', async () => {
    expect((await run(partial(), false)).result).not.toHaveProperty('unpopulatedPeriods');
    const full = partial();
    full.status = { ...full.status, '10': 'C' };
    expect((await run(full)).result).not.toHaveProperty('unpopulatedPeriods');
  });

  it('uses the time stride when time follows another dimension', async () => {
    const { result } = await run({
      ...jsonStat({ geo: ['DE', 'FR'], time: ['2024', '2025', '2026'] }),
      value: { '0': 1, '4': 2 },
    });
    expect(result).toHaveProperty('unpopulatedPeriods', ['2026']);
  });

  it('retains every gap beyond the eventual display bound and preserves index order', async () => {
    const periods = Array.from({ length: 30 }, (_, index) => String(2030 - index));
    const { result } = await run(
      { ...jsonStat({ time: periods, geo: ['DE'] }), value: { '29': 1 } },
      30,
    );
    expect(result.unpopulatedPeriods).toEqual(periods.slice(0, 29));
  });

  it('does not infer gaps from the decoder safety cap', async () => {
    const periods = ['2024', '2025'];
    const geos = Array.from({ length: 3000 }, (_, index) => `G${index}`);
    const { result } = await run({
      ...jsonStat({ time: periods, geo: geos }),
      value: Object.fromEntries(Array.from({ length: 6000 }, (_, index) => [String(index), index])),
    });
    expect(result.obsCount).toBe(6000);
    expect(result).not.toHaveProperty('unpopulatedPeriods');
    expect([...result.rows()]).toHaveLength(6000);
  });
});

describe('EurostatDataService — unmatched filter values on a successful query (#52)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const run = (name: string, filters: Record<string, string[]>, sinceP: string) => {
    fetchMock.mockResolvedValueOnce(okResponse(fixture(name)));
    return new EurostatDataService(mockConfig, mockStorage).queryDataset(
      'une_rt_m',
      filters,
      undefined,
      sinceP,
      undefined,
      undefined,
      'EN',
      50,
      createMockContext(),
    );
  };

  it('returns the matched observations and names the dropped value', async () => {
    const res = await run(
      'une-rt-m-geo-de-xx-since-2024-01',
      { geo: ['DE', 'XX'], unit: ['PC_ACT'], s_adj: ['SA'], age: ['TOTAL'], sex: ['T'] },
      '2024-01',
    );
    expect(res.obsCount).toBe(31);
    expect(res.unmatchedValues).toEqual({ geo: ['XX'] });
    expect(res.appliedFilters.geo).toEqual(['DE', 'XX']);
  });

  it('lists unmatched values in two dimensions', async () => {
    const res = await run(
      'une-rt-m-geo-de-xx-age-zzz-since-2026-01',
      {
        geo: ['DE', 'XX'],
        unit: ['PC_ACT'],
        s_adj: ['SA'],
        age: ['TOTAL', 'ZZZ'],
        sex: ['T'],
      },
      '2026-01',
    );
    expect(res.obsCount).toBe(7);
    expect(res.unmatchedValues).toEqual({ geo: ['XX'], age: ['ZZZ'] });
  });

  it('omits the field when every value matched, lowercase included', async () => {
    const res = await run(
      'une-rt-m-geo-de-lower-last3',
      { geo: ['de'], unit: ['PC_ACT'], s_adj: ['SA'], age: ['TOTAL'], sex: ['T'] },
      '2026-06',
    );
    expect(res.obsCount).toBe(2);
    expect(res).not.toHaveProperty('unmatchedValues');
  });
});

/** Every reply here is a live capture of the same filters and range the test sends. */
describe('EurostatDataService — a period range against the reply in hand (#84, #88)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const NAMA = { unit: ['CP_MEUR'], na_item: ['B1GQ'], geo: ['DE'] };
  const USD = { statinfo: ['AVG'], unit: ['NAC'], currency: ['USD'] };
  const DS = {
    reporter: ['DE'],
    partner: ['FR'],
    product: ['TOTAL'],
    flow: ['1'],
    indicators: ['VALUE_IN_EUROS'],
  };

  const send = (
    dataset: string,
    filters: Record<string, string[]>,
    since: string | undefined,
    until: string | undefined,
    lastN?: number,
  ) =>
    new EurostatDataService(mockConfig, mockStorage).queryDataset(
      dataset,
      filters,
      undefined,
      since,
      until,
      lastN,
      'EN',
      50,
      createMockContext(),
    );
  const reply = (body: JsonStatResponse) => fetchMock.mockResolvedValueOnce(okResponse(body));
  const sentUrl = (): URL => new URL(String(fetchMock.mock.calls[0]?.[0]));
  const emptyRangeOf = async (
    dataset: string,
    filters: Record<string, string[]>,
    name: string,
    since: string | undefined,
    until: string | undefined,
  ) => {
    reply(fixture(name));
    const err = await send(dataset, filters, since, until).catch((e: unknown) => e);
    expect(err).toMatchObject({ data: { reason: 'no_results' } });
    return ((err as McpError).data as { emptyRange?: unknown }).emptyRange;
  };

  describe('the bounds reaching Eurostat (#88)', () => {
    for (const [since, until, date] of [
      ['2022-06-15', '2022-06-15', '2022-06-15'],
      ['2022-D166', '2022-D166', '2022-06-15'],
      ['2022-06-15', '2022-D166', '2022-06-15'],
      ['2022-06-30', '2022-06', '2022-06-30'],
      ['2022', '2022-01-01', '2022-01-01'],
    ] as const) {
      it(`sends ${since} to ${until} as time=${date} alone`, async () => {
        reply(fixture('ert-bil-eur-d-usd-2022-06-15'));
        await send('ert_bil_eur_d', USD, since, until);
        const { searchParams } = sentUrl();
        expect(searchParams.getAll('time')).toEqual([date]);
        expect(searchParams.has('sinceTimePeriod')).toBe(false);
        expect(searchParams.has('untilTimePeriod')).toBe(false);
      });
    }

    for (const [label, since, until] of [
      ['two days', '2022-06-15', '2022-06-16'],
      ['one month', '2022-06', '2022-06'],
      ['one year', '2022', '2022'],
      ['one week', '2022-W24', '2022-W24'],
      ['a since bound alone', '2022-06-15', undefined],
      ['an until bound alone', undefined, '2022-06-15'],
    ] as const) {
      it(`sends ${label} as the bounds, unchanged`, async () => {
        reply(fixture('ert-bil-eur-d-usd-2022-06-15'));
        await send('ert_bil_eur_d', USD, since, until);
        const { searchParams } = sentUrl();
        expect(searchParams.has('time')).toBe(false);
        expect(searchParams.get('sinceTimePeriod')).toBe(since ?? null);
        expect(searchParams.get('untilTimePeriod')).toBe(until ?? null);
      });
    }

    it('returns the one observation of the day, without reporting time as a filter', async () => {
      reply(fixture('ert-bil-eur-d-usd-2022-06-15'));
      const res = await send('ert_bil_eur_d', USD, '2022-06-15', '2022-06-15');
      expect(res.obsCount).toBe(1);
      expect(res.timeRange).toEqual({ start: '2022-06-15', end: '2022-06-15' });
      expect(res.appliedFilters).toEqual(USD);
      expect(res).not.toHaveProperty('unmatchedValues');
    });

    it('does not read an empty day as an unmatched time value', async () => {
      reply(fixture('ert-bil-eur-d-usd-no-period'));
      const err = await send('ert_bil_eur_d', USD, '2022-06-18', '2022-06-18').catch(
        (e: unknown) => e,
      );
      expect((err as McpError).data).toMatchObject({ reason: 'no_results' });
      expect((err as McpError).data).not.toHaveProperty('unmatchedValues');
    });
  });

  describe('periods a bound falls inside, on a success (#84)', () => {
    it('reads the frequency from the freq index, which lists annual beside monthly periods', async () => {
      reply(fixture('comext/ds-045409-de-fr-2023-06-to-2023-12'));
      const res = await send('DS-045409', DS, '2023-06', '2023-12');
      expect(res.observations.map((o) => o.dimensions.freq?.code)).toContain('M');
      expect(res.periodCuts).toEqual([
        { bounds: ['since_period'], frequency: 'annual', period: '2023' },
      ]);
    });

    it('does not name a period past the coverage the reply reports', async () => {
      reply(fixture('nama-10-gdp-de-2024-to-2031-06'));
      const res = await send('nama_10_gdp', NAMA, '2024', '2031-06');
      expect(res.obsCount).toBe(2);
      expect(res).not.toHaveProperty('periodCuts');
    });

    it('carries nothing for bounds aligned to the frequency', async () => {
      reply(fixture('nama-10-gdp-de-2022'));
      expect(await send('nama_10_gdp', NAMA, '2022', '2022')).not.toHaveProperty('periodCuts');
    });

    it('carries nothing without bounds', async () => {
      reply(fixture('nama-10-gdp-de-2022'));
      expect(await send('nama_10_gdp', NAMA, undefined, undefined)).not.toHaveProperty(
        'periodCuts',
      );
    });

    it('carries nothing for last_n_periods', async () => {
      reply(fixture('nama-10-gdp-de-2022'));
      expect(await send('nama_10_gdp', NAMA, undefined, undefined, 1)).not.toHaveProperty(
        'periodCuts',
      );
    });

    it('carries nothing for a reply with no freq dimension', async () => {
      const { freq: _freq, ...dimension } =
        fixture('nama-10-gdp-de-2022-06-to-2024').dimension ?? {};
      reply({ ...fixture('nama-10-gdp-de-2022-06-to-2024'), dimension });
      const res = await send('nama_10_gdp', NAMA, '2022-06', '2024');
      expect(res.obsCount).toBe(2);
      expect(res).not.toHaveProperty('periodCuts');
    });

    it('survives coverage annotations it cannot read, deciding from the bounds alone', async () => {
      const body = fixture('nama-10-gdp-de-2022-06-to-2024');
      const annotation = body.extension?.annotation?.map((entry) =>
        entry.type?.startsWith('OBS_PERIOD_OVERALL') ? { ...entry, title: 'n/a' } : entry,
      );
      reply({ ...body, extension: { ...body.extension, ...(annotation && { annotation }) } });
      const res = await send('nama_10_gdp', NAMA, '2022-06', '2024');
      expect(res.periodCuts).toEqual([
        { bounds: ['since_period'], frequency: 'annual', period: '2022' },
      ]);
    });

    it('makes no second request to decide any of it', async () => {
      reply(fixture('nama-10-gdp-de-2022-06-to-2024'));
      await send('nama_10_gdp', NAMA, '2022-06', '2024');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('a time dimension that comes back empty (#84)', () => {
    const coverage = { oldest: '1975', latest: '2025' };

    it('says outside coverage for a range that misses what the reply reports', async () => {
      expect(
        await emptyRangeOf('nama_10_gdp', NAMA, 'nama-10-gdp-de-no-period', '2030', '2031'),
      ).toEqual({ kind: 'outside_coverage', coverage });
    });

    it('names the bounds that select a whole period', async () => {
      expect(
        await emptyRangeOf('nama_10_gdp', NAMA, 'nama-10-gdp-de-no-period', '2022-06', '2023-06'),
      ).toEqual({
        kind: 'no_whole_period',
        coverage,
        cuts: [
          { bounds: ['since_period'], frequency: 'annual', period: '2022' },
          { bounds: ['until_period'], frequency: 'annual', period: '2023' },
        ],
      });
    });

    it('says no published period for a weekend', async () => {
      expect(
        await emptyRangeOf(
          'ert_bil_eur_d',
          USD,
          'ert-bil-eur-d-usd-no-period',
          '2022-06-18',
          '2022-06-19',
        ),
      ).toEqual({
        kind: 'no_published_period',
        coverage: { oldest: '1974-07-01', latest: '2026-10-31' },
      });
    });

    it('says no published period for a survey gap', async () => {
      expect(
        await emptyRangeOf(
          'earn_ses_annual',
          { geo: ['DE'] },
          'earn-ses-annual-de-2020',
          '2020',
          '2020',
        ),
      ).toEqual({ kind: 'no_published_period', coverage: { oldest: '2002', latest: '2022' } });
    });

    it('decides from the bounds alone on a host that reports no coverage', async () => {
      expect(
        await emptyRangeOf('DS-045409', DS, 'comext/ds-045409-de-fr-no-period', '2031', '2032'),
      ).toEqual({ kind: 'no_published_period', coverage: {} });
      expect(
        await emptyRangeOf(
          'DS-045409',
          DS,
          'comext/ds-045409-de-fr-no-period',
          '2023-06-10',
          '2023-06-20',
        ),
      ).toEqual({
        kind: 'no_whole_period',
        coverage: {},
        cuts: [
          { bounds: ['since_period', 'until_period'], frequency: 'monthly', period: '2023-06' },
        ],
      });
    });

    it('diagnoses a one-day request from its bounds, though it went out as time', async () => {
      expect(
        await emptyRangeOf(
          'nama_10_gdp',
          NAMA,
          'nama-10-gdp-de-no-period',
          '2022-06-15',
          '2022-06-15',
        ),
      ).toEqual({
        kind: 'no_whole_period',
        coverage,
        cuts: [{ bounds: ['since_period', 'until_period'], frequency: 'annual', period: '2022' }],
      });
    });

    it('stays out of a time dimension that selected periods', async () => {
      reply(fixture('nama-10-gdp-de-until-1980'));
      const err = await send('nama_10_gdp', NAMA, undefined, '1980').catch((e: unknown) => e);
      expect((err as McpError).data).not.toHaveProperty('emptyRange');
    });
  });
});

// ---------------------------------------------------------------------------
// queryDataset — periods a series lacks (#90)
// ---------------------------------------------------------------------------

/**
 * `nama-10-gdp-de-fr-1975-to-1995` is the Statistics API reply to `geo` DE+FR, `unit`
 * CP_MEUR, `na_item` B1GQ, 1975–1995: France carries all 21 years, Germany only
 * 1991–1995, and the reply holds no cell at all for Germany's 16 earlier years.
 */
describe('EurostatDataService — periods a series lacks (#90)', () => {
  afterEach(() => vi.unstubAllGlobals());

  const STEP1 = { unit: ['CP_MEUR'], na_item: ['B1GQ'], geo: ['DE', 'FR'] };

  const run = (
    body: JsonStatResponse,
    periods: { since?: string; until?: string; lastN?: number } = { since: '1975', until: '1995' },
    preview = 50,
  ) => {
    const fetchMock = vi.fn(async () => okResponse(body));
    vi.stubGlobal('fetch', fetchMock);
    return new EurostatDataService(mockConfig, mockStorage)
      .queryDataset(
        'nama_10_gdp',
        STEP1,
        undefined,
        periods.since,
        periods.until,
        periods.lastN,
        'EN',
        preview,
        createMockContext(),
      )
      .then((result) => ({ result, fetchMock }));
  };
  /** A hand-built reply, queried with no filters and no period bounds. */
  const runBody = (
    dims: Record<string, string[]>,
    cells: Pick<JsonStatResponse, 'status' | 'value'>,
    preview = 50,
  ) => run({ ...jsonStat(dims), ...cells }, {}, preview);

  it('characterizes the step-1 slice: 26 observations, none missing, 1975–1995, 26 rows, one request', async () => {
    const { result, fetchMock } = await run(fixture('nama-10-gdp-de-fr-1975-to-1995'));
    expect(result.obsCount).toBe(26);
    expect(result.missingObsCount).toBe(0);
    expect(result.timeRange).toEqual({ start: '1975', end: '1995' });
    expect(result.observations).toHaveLength(26);
    const rows = [...result.rows()];
    expect(rows).toHaveLength(26);
    expect(rows.filter((row) => row.geo === 'DE').map((row) => row.time)).toEqual([
      '1991',
      '1992',
      '1993',
      '1994',
      '1995',
    ]);
    expect(rows.every((row) => typeof row.obs_value === 'number')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("counts Germany's 16 years without a cell as absent cells in 1 of 2 series", async () => {
    const { result, fetchMock } = await run(fixture('nama-10-gdp-de-fr-1975-to-1995'));
    expect(result.absentCellCount).toBe(16);
    expect(result.absentSeries).toEqual({ affected: 1, total: 2 });
    // Every period of every series is either an observation or an absent cell.
    expect(result.obsCount + result.absentCellCount).toBe(2 * 21);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives the same count whatever the preview bound, the period selection, or the rows staged', async () => {
    const body = fixture('nama-10-gdp-de-fr-1975-to-1995');
    for (const [periods, preview] of [
      [{ since: '1975', until: '1995' }, 1],
      [{ since: '1975', until: '1995' }, OBS_CAP],
      [{ lastN: 21 }, 50],
      [{}, 50],
    ] as const) {
      const { result, fetchMock } = await run(body, periods, preview);
      expect(result.observations).toHaveLength(Math.min(preview, 26));
      expect(result.absentCellCount).toBe(16);
      expect(result.absentSeries).toEqual({ affected: 1, total: 2 });
      // Staged rows stay observations: an absent cell is never a row.
      expect([...result.rows()]).toHaveLength(26);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it('reports zero and no affected series when every series covers every period', async () => {
    const { result } = await run(fixture('nama-10-gdp-de-2022-06-to-2024'), {
      since: '2022-06',
      until: '2024',
    });
    expect(result.obsCount).toBe(2);
    expect(result.absentCellCount).toBe(0);
    expect(result).not.toHaveProperty('absentSeries');
  });

  it('lacks no period of another frequency: the recorded annual-beside-monthly Comext pair gives 0', async () => {
    const { result } = await run(fixture('comext/ds-045409-de-fr-2023-06-to-2024'), {
      since: '2023-06',
      until: '2024',
    });
    // One annual series (2024) beside one monthly series (2023-06 … 2024-12): each carries
    // every period of its own frequency, and the 20 cross-frequency positions are no gap.
    expect(result.obsCount).toBe(20);
    expect(result.missingObsCount).toBe(0);
    expect(result.absentCellCount).toBe(0);
    expect(result).not.toHaveProperty('absentSeries');
  });

  it('counts each frequency a series carries apart, and only those it carries', async () => {
    const { result } = await runBody(
      { geo: ['DE', 'FR'], time: ['2023', '2023-01', '2023-02', '2023-03'] },
      // DE carries 2023 and 2023-01: it lacks 2023-02 and 2023-03. FR carries 2023-02 and
      // 2023-03: it lacks 2023-01, and no annual period, since it carries none.
      { value: { '0': 1, '1': 2, '6': 3, '7': 4 } },
    );
    expect(result.obsCount).toBe(4);
    expect(result.absentCellCount).toBe(3);
    expect(result.absentSeries).toEqual({ affected: 2, total: 2 });
  });

  it('never counts a status-only, text, or null cell, and ignores keys outside the cube', async () => {
    const { result } = await runBody(
      { geo: ['DE', 'FR'], time: ['2020', '2021', '2022', '2023', '2024'] },
      {
        // DE: a number, a text value, a null; it lacks 2023. FR: a status-only 2020 beside
        // three numbers; it lacks 2023 too, inside the span both series' 2024 closes. Keys -1
        // and 99 fall outside the 10-cell cube.
        value: { '0': 1, '1': 'KG', '2': null, '4': 6, '6': 7, '7': 8, '9': 9, '99': 9 },
        status: { '5': ':', '-1': 'C' },
      },
    );
    expect(result.obsCount).toBe(8);
    expect(result.missingObsCount).toBe(3);
    expect(result.absentCellCount).toBe(2);
    expect(result.absentSeries).toEqual({ affected: 2, total: 2 });
  });

  it('never counts a series that has no cell in the match', async () => {
    const { result } = await runBody(
      { geo: ['DE', 'FR', 'IT'], time: ['2020', '2021', '2022'] },
      // IT is in the reply's index with no cell at all: it is no series of this match.
      { value: { '0': 1, '3': 2, '4': 3, '5': 4 } },
    );
    expect(result.absentCellCount).toBe(2);
    expect(result.absentSeries).toEqual({ affected: 1, total: 2 });
  });

  it('removes the time coordinate wherever time sits in the dimension order', async () => {
    // time between geo and unit: strides [6, 2, 1], so a series is (geo, unit) and its cells
    // are two indexes apart. DE/A carries 2024–2025, DE/B all three years, FR/A only 2026,
    // FR/B nothing.
    const { result } = await runBody(
      { geo: ['DE', 'FR'], time: ['2024', '2025', '2026'], unit: ['A', 'B'] },
      { value: { '0': 1, '2': 2, '1': 3, '3': 4, '5': 5, '10': 6 } },
    );
    expect(result.obsCount).toBe(6);
    expect(result.absentCellCount).toBe(3);
    expect(result.absentSeries).toEqual({ affected: 2, total: 3 });

    // time first: each series' cells are a whole time slice apart.
    const timeFirst = await runBody(
      { time: ['2024', '2025', '2026'], geo: ['DE', 'FR'] },
      { value: { '0': 1, '2': 2, '5': 3 } },
    );
    expect(timeFirst.result.absentCellCount).toBe(3);
    expect(timeFirst.result.absentSeries).toEqual({ affected: 2, total: 2 });
  });

  it('counts past the decode cap, from the cell keys rather than the decoded rows', async () => {
    const periods = Array.from({ length: 60 }, (_, i) => String(2000 + i));
    const geos = Array.from({ length: 100 }, (_, i) => `G${i}`);
    const value: Record<string, number> = {};
    for (let i = 0; i < 6000; i++) value[String(i)] = i;
    delete value['10']; // G10 lacks 2000, inside the cap
    delete value['5500']; // G0 lacks 2055, past it
    const { result } = await runBody({ time: periods, geo: geos }, { value }, OBS_CAP);
    expect(result.observations).toHaveLength(OBS_CAP);
    expect(result.obsCount).toBe(5998);
    expect(result.absentCellCount).toBe(2);
    expect(result.absentSeries).toEqual({ affected: 2, total: 100 });
  });

  it('agrees with the bulk download of the same slice, flagged cells included', async () => {
    // DE lacks 2021 and publishes 2023 flagged "m"; FR publishes 2021 as confidential and
    // lacks 2023. The TSV writes each lacked period as a bare ":"; the Statistics API has no
    // cell there and carries the flagged cells as status-only.
    const { result } = await runBody(
      { freq: ['A'], geo: ['DE', 'FR'], time: ['2021', '2022', '2023'] },
      { value: { '1': 94.4, '4': 1 }, status: { '1': 'p', '2': 'm', '3': 'C' } },
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            'freq,geo\\TIME_PERIOD\t2021 \t2022 \t2023 \r\nA,DE\t: \t94.4 p\t: m\r\nA,FR\t: @C\t1.0 \t: \r\n',
          ),
      ),
    );
    const download = await new EurostatBulkService(mockConfig, mockStorage).startDownload(
      'nama_10_gdp',
      [],
      {},
      undefined,
      undefined,
      createMockContext(),
    );
    for await (const _row of download.rows()) {
      // drained for the counters
    }
    expect(result).toMatchObject({ obsCount: 4, missingObsCount: 2, absentCellCount: 2 });
    expect(download.stats).toMatchObject({ rowCount: 6, missingCount: 4, absentCellCount: 2 });
    expect(result.obsCount + result.absentCellCount).toBe(download.stats.rowCount);
    expect(result.missingObsCount + result.absentCellCount).toBe(download.stats.missingCount);
  });

  it('counts no period whose code has no known shape, and nothing without a time dimension', async () => {
    const { result } = await runBody(
      { geo: ['DE', 'FR'], time: ['2024', '2024-H1', '2024-H2', '2025', '2026'] },
      // DE carries 2024, 2024-H1 and 2026: it lacks 2025, inside the annual span, and not
      // 2024-H2, whose shape is unknown though DE has a cell at another unknown-shaped period.
      // FR's only cell is at 2024-H1, so it carries no frequency it could lack a period of.
      { value: { '0': 1, '1': 2, '4': 3, '6': 4 } },
    );
    expect(result.absentCellCount).toBe(1);
    expect(result.absentSeries).toEqual({ affected: 1, total: 2 });

    const timeless = await runBody({ geo: ['DE', 'FR', 'IT'] }, { value: { '1': 5 } });
    expect(timeless.result.obsCount).toBe(1);
    expect(timeless.result.absentCellCount).toBe(0);
    expect(timeless.result).not.toHaveProperty('absentSeries');
  });
});

/** Run one query against a recorded or hand-built reply, with the inputs that produced it. */
function queryReply(
  datasetCode: string,
  body: JsonStatResponse,
  filters: Record<string, string[]>,
  options: { geoLevel?: GeoLevel; lastN?: number; since?: string; until?: string } = {},
) {
  const fetchMock = vi.fn(async () => okResponse(body));
  vi.stubGlobal('fetch', fetchMock);
  return new EurostatDataService(mockConfig, mockStorage)
    .queryDataset(
      datasetCode,
      filters,
      options.geoLevel,
      options.since,
      options.until,
      options.lastN,
      'EN',
      50,
      createMockContext(),
    )
    .then((result) => ({ result, fetchMock }));
}

/** Every recorded reply here is a live capture of the filters and periods its test sends. */
describe('EurostatDataService — values with no cell in the match (#96)', () => {
  afterEach(() => vi.unstubAllGlobals());

  const UNIT = { unit: ['PPS_HAB_EU27_2020'] };

  it('names the requested values the match has no cell for (step 1)', async () => {
    const { result, fetchMock } = await queryReply(
      'nama_10r_2gdp',
      fixture('nama-10r-2gdp-de11-no02-ch01-last1'),
      { ...UNIT, geo: ['DE11', 'NO02', 'CH01'] },
      { lastN: 1 },
    );
    expect(result.emptyValues).toEqual({ geo: ['NO02', 'CH01'] });
    expect(result).toMatchObject({ obsCount: 1, absentCellCount: 0 });
    expect(result).not.toHaveProperty('unmatchedValues');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('drops a value once the selection reaches its cells, leaving the absent count as it was', async () => {
    const { result } = await queryReply(
      'nama_10r_2gdp',
      fixture('nama-10r-2gdp-de11-no02-ch01-last4'),
      { ...UNIT, geo: ['DE11', 'NO02', 'CH01'] },
      { lastN: 4 },
    );
    expect(result.emptyValues).toEqual({ geo: ['CH01'] });
    expect(result.absentCellCount).toBe(3);
    expect(result.absentSeries).toEqual({ affected: 1, total: 2 });
  });

  it('lists every geo code of the level with no cell under geo_level (step 3)', async () => {
    const { result } = await queryReply(
      'nama_10r_2gdp',
      fixture('nama-10r-2gdp-nuts2-last1'),
      UNIT,
      { geoLevel: 'nuts2', lastN: 1 },
    );
    expect(result.obsCount).toBe(276);
    expect(result.emptyValues).toEqual({
      geo: [
        ...['BEZZ', 'DKZZ', 'ESZZ', 'FRZZ', 'ITZZ', 'LVZZ', 'HUZZ', 'MTZZ', 'NLZZ', 'ATZZ'],
        ...['PTZZ', 'ROZZ', 'FIZZ', 'SEZZ', 'NO02', 'NO06', 'NO07', 'NO08', 'NO09', 'NO0A'],
        ...['NO0B', 'NOZZ', 'CH01', 'CH02', 'CH03', 'CH04', 'CH05', 'CH06', 'CH07', 'AL01'],
        ...['AL02', 'AL03', 'RSZZ'],
      ],
    });
  });

  it('keeps a value the index lacks apart from one it lists without a cell', async () => {
    const { result } = await queryReply(
      'nama_10r_2gdp',
      fixture('nama-10r-2gdp-de11-xx99-ch01-last1'),
      { ...UNIT, geo: ['DE11', 'XX99', 'CH01'] },
      { lastN: 1 },
    );
    expect(result.unmatchedValues).toEqual({ geo: ['XX99'] });
    expect(result.emptyValues).toEqual({ geo: ['CH01'] });
  });

  it('matches values and the key in any case, reporting each spelling once, as sent', async () => {
    const { result } = await queryReply(
      'nama_10r_2gdp',
      fixture('nama-10r-2gdp-de11-no02-ch01-last1'),
      { ...UNIT, GEO: ['de11', 'no02', 'Ch01', 'no02'] },
      { lastN: 1 },
    );
    expect(result.emptyValues).toEqual({ GEO: ['no02', 'Ch01'] });
    expect(result).not.toHaveProperty('unmatchedValues');
  });

  it('counts a status-only cell as a cell: the all-confidential slice names no value', async () => {
    const { result } = await queryReply(
      'sts_inpr_m',
      fixture('sts-inpr-m-ie-confidential'),
      { indic_bt: ['PRD'], nace_r2: ['B'], s_adj: ['CA'], unit: ['I21'], geo: ['IE'] },
      { since: '2023-01', until: '2023-06' },
    );
    expect(result.obsCount).toBe(6);
    expect(result).not.toHaveProperty('emptyValues');
  });

  it('reports no unfiltered dimension, though its index lists a code with no cell', async () => {
    // `citizen` is unfiltered, and its NRP code has no cell in this slice.
    const { result } = await queryReply(
      'lfsa_egan',
      fixture('lfsa-egan-mt-lu-cy-ee-2010-to-2022'),
      { geo: ['MT', 'LU', 'CY', 'EE'], sex: ['F'], age: ['Y15-24'], unit: ['THS_PER'] },
      { since: '2010', until: '2022' },
    );
    expect(result.dimensionsUsed).toContain('citizen');
    expect(result).not.toHaveProperty('emptyValues');
  });

  it('reports a filtered non-geo dimension the same way, and never a time value', async () => {
    const { result } = await queryReply(
      'test_ds',
      // Unit A has a 2024 cell; unit B has none, and neither has a 2025 cell.
      { ...jsonStat({ unit: ['A', 'B'], geo: ['DE'], time: ['2024', '2025'] }), value: { '0': 1 } },
      { unit: ['A', 'B'], time: ['2024', '2025'] },
    );
    expect(result.emptyValues).toEqual({ unit: ['B'] });
  });

  it('derives the empty positions Eurostat lists, on every recorded reply that carries them', () => {
    const svc = new EurostatDataService(mockConfig, mockStorage);
    const root = new URL('../fixtures/', import.meta.url);
    let compared = 0;
    for (const name of readdirSync(root, { recursive: true }) as string[]) {
      if (!name.endsWith('.json')) continue;
      const data = JSON.parse(readFileSync(new URL(name, root), 'utf8')) as JsonStatResponse & {
        extension?: { 'positions-with-no-data'?: Record<string, number[]> };
      };
      const listed = data.extension?.['positions-with-no-data'];
      if (!listed || !data.id) continue;
      const dims = data.id.filter((dim) => dim !== 'time');
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const scan = (svc as any).scanCells(data, dims) as {
        emptyCodes: Map<string, string[]>;
        unpopulatedPeriods: string[];
      };
      /** The codes at the positions Eurostat lists for a dimension. */
      const codesListed = (dim: string) => {
        const at = Object.entries(data.dimension?.[dim]?.category?.index ?? {})
          .sort(([, a], [, b]) => a - b)
          .map(([code]) => code);
        return (listed[dim] ?? []).map((position) => at[position]);
      };
      for (const dim of dims) {
        expect(scan.emptyCodes.get(dim), `${name} ${dim}`).toEqual(codesListed(dim));
      }
      expect(scan.unpopulatedPeriods, `${name} time`).toEqual(codesListed('time'));
      compared++;
    }
    // Every recorded envelope but the hand-trimmed excerpt carries the list.
    expect(compared).toBeGreaterThanOrEqual(40);
  });
});

/** Every recorded reply here is a live capture of the filters and periods its test sends. */
describe("EurostatDataService — periods outside a frequency's populated span (#97)", () => {
  afterEach(() => vi.unstubAllGlobals());

  const WINE_TO_US = {
    partner: ['US'],
    product: ['2204'],
    flow: ['2'],
    indicators: ['VALUE_IN_EUROS'],
  };
  const months = (year: number, from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => `${year}-${String(from + i).padStart(2, '0')}`);
  const years = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => String(from + i));

  it('leaves the months past the latest with a cell out of the count (step 1)', async () => {
    const { result, fetchMock } = await queryReply(
      'DS-045409',
      fixture('comext/ds-045409-m-de-fr-it-es-us-2204-since-2026-01'),
      { freq: ['M'], reporter: ['DE', 'FR', 'IT', 'ES'], ...WINE_TO_US },
      { since: '2026-01' },
    );
    expect(result).toMatchObject({ obsCount: 32, absentCellCount: 0 });
    expect(result).not.toHaveProperty('absentSeries');
    expect(result.outsideSpans).toEqual([
      {
        frequency: 'M',
        kind: 'edges',
        first: '2026-01',
        last: '2026-08',
        before: [],
        after: months(2026, 9, 12),
      },
    ]);
    expect(result.latestWithCell).toBe('2026-08');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('counts the years a series lacks inside the span another series opens (step 3)', async () => {
    // RS starts in 2000, ME in 2006: ME's 2000–2005 are absent cells, 1996–1999 are not.
    const { result } = await queryReply(
      'nama_10_pc',
      fixture('nama-10-pc-me-rs-last30'),
      { geo: ['ME', 'RS'], unit: ['CP_PPS_EU27_2020_HAB'], na_item: ['B1GQ'] },
      { lastN: 30 },
    );
    expect(result).toMatchObject({ obsCount: 46, absentCellCount: 6 });
    expect(result.absentSeries).toEqual({ affected: 1, total: 2 });
    expect(result.outsideSpans).toEqual([
      {
        frequency: 'A',
        kind: 'edges',
        first: '2000',
        last: '2025',
        before: years(1996, 1999),
        after: [],
      },
    ]);
    expect(result.unpopulatedPeriods).toEqual(years(1996, 1999));
  });

  it('settles each frequency of a mixed slice apart', async () => {
    const { result } = await queryReply(
      'DS-045409',
      fixture('comext/ds-045409-de-fr-us-2204-since-2025-01'),
      { reporter: ['DE', 'FR'], ...WINE_TO_US },
      { since: '2025-01' },
    );
    expect(result.absentCellCount).toBe(0);
    expect(result).not.toHaveProperty('absentSeries');
    expect(result.outsideSpans).toEqual([
      {
        frequency: 'M',
        kind: 'edges',
        first: '2025-01',
        last: '2026-08',
        before: [],
        after: months(2026, 9, 12),
      },
      { frequency: 'A', kind: 'edges', first: '2025', last: '2025', before: [], after: ['2026'] },
    ]);
    expect(result.latestWithCell).toBe('2026-08');
  });

  it('tells a gap from a lag by the match, not by the cell', async () => {
    // NO02 publishes 2020–2021. Beside DE11, which publishes through 2024, its 2022–2024 are
    // absent cells; alone, they lie past the slice's latest period with a cell.
    const beside = await queryReply(
      'nama_10r_2gdp',
      fixture('nama-10r-2gdp-de11-no02-since-2020'),
      { unit: ['PPS_HAB_EU27_2020'], geo: ['DE11', 'NO02'] },
      { since: '2020' },
    );
    expect(beside.result.absentCellCount).toBe(3);
    expect(beside.result.absentSeries).toEqual({ affected: 1, total: 2 });
    expect(beside.result).not.toHaveProperty('outsideSpans');

    const alone = await queryReply(
      'nama_10r_2gdp',
      fixture('nama-10r-2gdp-no02-since-2020'),
      { unit: ['PPS_HAB_EU27_2020'], geo: ['NO02'] },
      { since: '2020' },
    );
    expect(alone.result.absentCellCount).toBe(0);
    expect(alone.result.outsideSpans).toEqual([
      {
        frequency: 'A',
        kind: 'edges',
        first: '2020',
        last: '2021',
        before: [],
        after: years(2022, 2024),
      },
    ]);
  });

  it('leaves the years before the first with a cell out of the count', async () => {
    const { result } = await queryReply(
      'nama_10_gdp',
      fixture('nama-10-gdp-de-1975-to-1995'),
      { unit: ['CP_MEUR'], na_item: ['B1GQ'], geo: ['DE'] },
      { since: '1975', until: '1995' },
    );
    expect(result).toMatchObject({ obsCount: 5, absentCellCount: 0 });
    expect(result.outsideSpans).toEqual([
      {
        frequency: 'A',
        kind: 'edges',
        first: '1991',
        last: '1995',
        before: years(1975, 1990),
        after: [],
      },
    ]);
  });

  it('names both ends of a last-N window', async () => {
    const { result } = await queryReply(
      'nama_10r_2gdp',
      fixture('nama-10r-2gdp-no02-last30'),
      { unit: ['PPS_HAB_EU27_2020'], geo: ['NO02'] },
      { lastN: 30 },
    );
    expect(result).toMatchObject({ obsCount: 14, absentCellCount: 0 });
    expect(result.outsideSpans).toEqual([
      {
        frequency: 'A',
        kind: 'edges',
        first: '2008',
        last: '2021',
        before: years(2000, 2007),
        after: years(2022, 2024),
      },
    ]);
    expect(result.unpopulatedPeriods).toEqual([...years(2000, 2007), ...years(2022, 2024)]);
  });

  it('names the trailing months of a last-N window and the latest month with a cell', async () => {
    const { result } = await queryReply(
      'DS-045409',
      fixture('comext/ds-045409-m-de-us-2204-last6'),
      { freq: ['M'], reporter: ['DE'], ...WINE_TO_US },
      { lastN: 6 },
    );
    expect(result).toMatchObject({ obsCount: 2, absentCellCount: 0 });
    expect(result.outsideSpans).toEqual([
      {
        frequency: 'M',
        kind: 'edges',
        first: '2026-07',
        last: '2026-08',
        before: [],
        after: months(2026, 9, 12),
      },
    ]);
    expect(result.latestWithCell).toBe('2026-08');
    expect(result.unpopulatedPeriods).toEqual(months(2026, 9, 12));
  });

  it('names a frequency with no cell at all, which no series lacks', async () => {
    const { result } = await queryReply(
      'test_ds',
      // Monthly 2026-01–2026-02 both carry cells; the annual 2026 carries none.
      {
        ...jsonStat({ geo: ['DE'], time: ['2026-01', '2026-02', '2026'] }),
        value: { '0': 1, '1': 2 },
      },
      {},
    );
    expect(result.absentCellCount).toBe(0);
    expect(result.outsideSpans).toEqual([{ frequency: 'A', kind: 'empty', periods: ['2026'] }]);
    expect(result.latestWithCell).toBe('2026-02');
  });

  it('keeps every count the span leaves alone: a covered span, the mixed pair, the #90 slice', async () => {
    // FR covers 1975–1995, so Germany's 16 missing years stay inside the span.
    const deFr = await queryReply(
      'nama_10_gdp',
      fixture('nama-10-gdp-de-fr-1975-to-1995'),
      { unit: ['CP_MEUR'], na_item: ['B1GQ'], geo: ['DE', 'FR'] },
      { since: '1975', until: '1995' },
    );
    expect(deFr.result.absentCellCount).toBe(16);
    expect(deFr.result).not.toHaveProperty('outsideSpans');

    const pair = await queryReply(
      'DS-045409',
      fixture('comext/ds-045409-de-fr-2023-06-to-2024'),
      {
        reporter: ['DE'],
        partner: ['FR'],
        product: ['TOTAL'],
        flow: ['1'],
        indicators: ['VALUE_IN_EUROS'],
      },
      { since: '2023-06', until: '2024' },
    );
    expect(pair.result.absentCellCount).toBe(0);
    expect(pair.result).not.toHaveProperty('outsideSpans');

    const lfsa = await queryReply(
      'lfsa_egan',
      fixture('lfsa-egan-mt-lu-cy-ee-2010-to-2022'),
      { geo: ['MT', 'LU', 'CY', 'EE'], sex: ['F'], age: ['Y15-24'], unit: ['THS_PER'] },
      { since: '2010', until: '2022' },
    );
    expect(lfsa.result).toMatchObject({ absentCellCount: 27, missingObsCount: 50 });
    expect(lfsa.result).not.toHaveProperty('outsideSpans');
  });
});

describe('EurostatDataService — metadata cache budget accounts for description and notes (#121)', () => {
  const BUDGET = 64 * 1024 * 1024;
  const sizedConstraint = (share: number) => {
    const code = 'U'.repeat(996);
    const count = Math.round((share * BUDGET) / 4_000);
    const units = Array.from(
      { length: count },
      (_, i) => `<c:Value>${code}${String(i).padStart(4, '0')}</c:Value>`,
    ).join('');
    return SDMX_CONSTRAINT_XML.replace(
      /<c:KeyValue id="unit">.*?<\/c:KeyValue>/s,
      `<c:KeyValue id="unit">${units}</c:KeyValue>`,
    );
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('charges meta.description and meta.notes bytes against the 64 MiB metadata cache budget', async () => {
    const dataflowCalls = new Map<string, number>();
    const nearA = sizedConstraint(0.45);
    const nearB = sizedConstraint(0.45);
    // ~8 MB estimated (2 bytes/char × 4M chars), pushing total past 64 MiB when near_a + near_b occupy ~57.6 MiB.
    const bigDescDataflow = SDMX_DATAFLOW_XML.replaceAll('EARN_SES_ANNUAL', 'DESC_HEAVY').replace(
      '</s:Dataflow>',
      `<c:Description xml:lang="en">${'D'.repeat(4_000_000)}</c:Description></s:Dataflow>`,
    );
    // 2,000 notes × ~2,000-char URL (~8 MB estimated), also pushing past the remaining headroom.
    const bigNotesXml = Array.from(
      { length: 2_000 },
      (_, i) =>
        `<c:Annotation><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>https://example.test/${String(i).padStart(4, '0')}/${'x'.repeat(1_970)}</c:AnnotationURL><c:AnnotationText xml:lang="en">Information note</c:AnnotationText></c:Annotation>`,
    ).join('');
    const bigNotesDataflow = SDMX_DATAFLOW_XML.replaceAll('EARN_SES_ANNUAL', 'NOTES_HEAVY').replace(
      '</c:Annotations>',
      `${bigNotesXml}</c:Annotations>`,
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const { pathname } = new URL(String(input));
        const code = pathname.split('/').at(-2)?.toLowerCase() ?? '';
        if (pathname.includes('/dataflow/')) {
          dataflowCalls.set(code, (dataflowCalls.get(code) ?? 0) + 1);
          if (code === 'desc_heavy') return new Response(bigDescDataflow);
          if (code === 'notes_heavy') return new Response(bigNotesDataflow);
          return new Response(SDMX_DATAFLOW_XML.replaceAll('EARN_SES_ANNUAL', code.toUpperCase()));
        }
        if (code === 'near_a') return new Response(nearA);
        if (code === 'near_b') return new Response(nearB);
        return new Response(SDMX_CONSTRAINT_XML);
      }),
    );

    const ctx = createMockContext();

    // 1) meta.description pushes total past 64 MiB and evicts LRU near_a.
    const descService = new EurostatDataService(mockConfig, mockStorage);
    await descService.getDatasetInfo('near_a', ctx);
    await descService.getDatasetInfo('near_b', ctx);
    await descService.getDatasetInfo('desc_heavy', ctx);
    await descService.getDatasetInfo('near_a', ctx);
    expect(dataflowCalls.get('near_a')).toBe(2);

    // 2) meta.notes pushes total past 64 MiB and evicts LRU near_a.
    dataflowCalls.clear();
    const notesService = new EurostatDataService(mockConfig, mockStorage);
    await notesService.getDatasetInfo('near_a', ctx);
    await notesService.getDatasetInfo('near_b', ctx);
    await notesService.getDatasetInfo('notes_heavy', ctx);
    await notesService.getDatasetInfo('near_a', ctx);
    expect(dataflowCalls.get('near_a')).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Lightweight dataset status check, caching, degradation, and queryDataset fields (#126)
// ---------------------------------------------------------------------------

describe('EurostatDataService — getDatasetStatus and queryDataset status fields (#126)', () => {
  const readFixture = (name: string) =>
    readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const svc = () => new EurostatDataService(mockConfig, mockStorage);

  it('fetches ?references=none on the right host (main + Comext), caches for 1h across case spellings, and re-fetches after TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const manrXml = readFixture('status-prc-hicp-manr.xml');
    const comextXml = readFixture('status-ds-045409.xml');
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input));
      if (
        url.pathname.includes('/ESTAT/prc_hicp_manr') ||
        url.pathname.includes('/ESTAT/PRC_HICP_MANR')
      ) {
        return new Response(manrXml, { status: 200 });
      }
      if (url.pathname.includes('/ESTAT/DS-045409')) {
        return new Response(comextXml, { status: 200 });
      }
      return unmockedFetch(input);
    });

    const service = svc();
    const ctx = createMockContext();

    const first = await service.getDatasetStatus('prc_hicp_manr', ctx);
    expect(first).toEqual({
      checked: true,
      lastUpdated: '2026-02-06T23:00:00+0100',
      metadataUrl: 'https://ec.europa.eu/eurostat/cache/metadata/en/prc_hicp_esms.htm',
      replacedBy: 'prc_hicp_minr',
    });
    const firstUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(firstUrl.pathname).toBe(
      '/eurostat/api/dissemination/sdmx/2.1/dataflow/ESTAT/prc_hicp_manr',
    );
    expect(firstUrl.searchParams.get('references')).toBe('none');

    // Case-insensitive cache hit: 0 extra requests, even when deadlineMs <= 0.
    const cached = await service.getDatasetStatus('PRC_HICP_MANR', ctx, 0);
    expect(cached).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Comext host routing.
    const comext = await service.getDatasetStatus('DS-045409', ctx);
    expect(comext).toEqual({
      checked: true,
      lastUpdated: '2026-12-16T11:00:00+0100',
      metadataUrl: 'https://ec.europa.eu/eurostat/cache/metadata/en/ext_go_detail_sims.htm',
    });
    const comextUrl = new URL(String(fetchMock.mock.calls[1]?.[0]));
    expect(comextUrl.pathname).toBe(
      '/eurostat/api/comext/dissemination/sdmx/2.1/dataflow/ESTAT/DS-045409',
    );
    expect(comextUrl.searchParams.get('references')).toBe('none');

    // After 1 hour TTL, status expires and re-fetches.
    vi.setSystemTime(Date.now() + 60 * 60 * 1000 + 1);
    const refreshed = await service.getDatasetStatus('prc_hicp_manr', ctx);
    expect(refreshed).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('populates cached status automatically when getDatasetInfo / getDimensionValues settles (0 extra requests)', async () => {
    const dataflowXml = readFixture('status-prc-hicp-manr.xml').replace(
      '</m:Structures>',
      '<s:DataStructures><s:DataStructure id="PRC_HICP_MANR"><s:DataStructureComponents><s:DimensionList><s:Dimension id="geo" position="1"/><s:TimeDimension id="TIME_PERIOD" position="2"/></s:DimensionList></s:DataStructureComponents></s:DataStructure></s:DataStructures></m:Structures>',
    );
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/dataflow/')) return new Response(dataflowXml, { status: 200 });
      if (url.pathname.includes('/contentconstraint/')) {
        return new Response(SDMX_CONSTRAINT_XML, { status: 200 });
      }
      return unmockedFetch(input);
    });

    const service = svc();
    const ctx = createMockContext();
    await service.getDatasetInfo('prc_hicp_manr', ctx);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const status = await service.getDatasetStatus('prc_hicp_manr', ctx);
    expect(status).toEqual({
      checked: true,
      lastUpdated: '2026-02-06T23:00:00+0100',
      metadataUrl: 'https://ec.europa.eu/eurostat/cache/metadata/en/prc_hicp_esms.htm',
      replacedBy: 'prc_hicp_minr',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // getDatasetMetadataUrl reuses the same cached StatusPart with 0 extra requests.
    expect(await service.getDatasetMetadataUrl('PRC_HICP_MANR', ctx)).toBe(
      'https://ec.europa.eu/eurostat/cache/metadata/en/prc_hicp_esms.htm',
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['HTTP 404', async () => new Response('Not found', { status: 404 })],
    ['HTTP 403', async () => new Response('Forbidden', { status: 403 })],
    ['HTTP 429', async () => new Response('Too Many Requests', { status: 429 })],
    ['HTTP 500', async () => new Response('Server Error', { status: 500 })],
    ['HTTP 503', async () => new Response('Unavailable', { status: 503 })],
    ['network error', async () => Promise.reject(new TypeError('fetch failed'))],
    ['malformed XML', async () => new Response('<unclosed', { status: 200 })],
    ['empty body', async () => new Response('', { status: 200 })],
    [
      'wrong dataset XML',
      async () => new Response(readFixture('status-ds-045409.xml'), { status: 200 }),
    ],
  ])(
    'degrades %s to { checked: false } with maxRetries: 0 and never caches the failure',
    async (_label, responder) => {
      const service = svc();
      const ctx = createMockContext();
      fetchMock.mockImplementationOnce(responder);
      const failed = await service.getDatasetStatus('prc_hicp_manr', ctx);
      expect(failed).toEqual({ checked: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Not cached: next call fetches again and succeeds.
      fetchMock.mockImplementationOnce(
        async () => new Response(readFixture('status-prc-hicp-manr.xml'), { status: 200 }),
      );
      const recovered = await service.getDatasetStatus('prc_hicp_manr', ctx);
      expect(recovered).toEqual({
        checked: true,
        lastUpdated: '2026-02-06T23:00:00+0100',
        metadataUrl: 'https://ec.europa.eu/eurostat/cache/metadata/en/prc_hicp_esms.htm',
        replacedBy: 'prc_hicp_minr',
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it('bounds getDatasetStatus by 5s default, custom deadlineMs, stalled body, and skips fetch when deadlineMs <= 0', async () => {
    vi.useFakeTimers();
    const service = svc();
    const ctx = createMockContext();

    // deadlineMs <= 0 skips fetch immediately.
    expect(await service.getDatasetStatus('prc_hicp_manr', ctx, 0)).toEqual({ checked: false });
    expect(await service.getDatasetStatus('prc_hicp_manr', ctx, -100)).toEqual({ checked: false });
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // Header timeout at custom deadlineMs (1_500 ms).
    fetchMock.mockImplementationOnce(
      (_input: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );
    const customPending = service.getDatasetStatus('prc_hicp_manr', ctx, 1_500);
    await vi.advanceTimersByTimeAsync(1_501);
    expect(await customPending).toEqual({ checked: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Stalled body after 200 headers times out at 5_000 ms cap (even when deadlineMs is larger).
    fetchMock.mockImplementationOnce((_input: unknown, init?: RequestInit) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('<?xml version="1.0"?><m:Structure>'));
              init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
                once: true,
              });
            },
          }),
          { status: 200 },
        ),
      ),
    );
    let stalledSettled = false;
    const stalledPending = service.getDatasetStatus('prc_hicp_manr', ctx, 20_000).finally(() => {
      stalledSettled = true;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(stalledSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(await stalledPending).toEqual({ checked: false });
    expect(stalledSettled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rethrows caller cancellation (pre-aborted, mid-headers, mid-body) instead of degrading', async () => {
    const service = svc();

    // 1. Pre-aborted signal never fetches.
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      service.getDatasetStatus('prc_hicp_manr', createMockContext({ signal: preAborted.signal })),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // 2. Aborted mid-headers.
    const midHeaders = new AbortController();
    fetchMock.mockImplementationOnce(
      (_input: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          queueMicrotask(() => midHeaders.abort());
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );
    await expect(
      service.getDatasetStatus('prc_hicp_manr', createMockContext({ signal: midHeaders.signal })),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });

    // 3. Aborted mid-body.
    const midBody = new AbortController();
    fetchMock.mockImplementationOnce((_input: unknown, init?: RequestInit) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('<m:Structure>'));
              queueMicrotask(() => midBody.abort());
              init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
                once: true,
              });
            },
          }),
          { status: 200 },
        ),
      ),
    );
    await expect(
      service.getDatasetStatus('prc_hicp_manr', createMockContext({ signal: midBody.signal })),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  });

  it('queryDataset extracts lastUpdated and EN replacedBy (success + empty no_results) without extra requests', async () => {
    const service = svc();
    const ctx = createMockContext();

    // EN success carries both lastUpdated and replacedBy.
    fetchMock.mockImplementationOnce(
      async () => new Response(readFixture('hicp-manr-en.json'), { status: 200 }),
    );
    const en = await service.queryDataset(
      'prc_hicp_manr',
      {},
      undefined,
      undefined,
      undefined,
      1,
      'EN',
      25,
      ctx,
    );
    expect(en.lastUpdated).toBe('2026-02-06T23:00:00+0100');
    expect(en.replacedBy).toBe('prc_hicp_minr');

    // FR success keeps lastUpdated and leaves replacedBy undefined (for tool status lookup).
    fetchMock.mockImplementationOnce(
      async () => new Response(readFixture('hicp-manr-fr.json'), { status: 200 }),
    );
    const fr = await service.queryDataset(
      'prc_hicp_manr',
      {},
      undefined,
      undefined,
      undefined,
      1,
      'FR',
      25,
      ctx,
    );
    expect(fr.lastUpdated).toBe('2026-02-06T23:00:00+0100');
    expect(fr.replacedBy).toBeUndefined();

    // EN empty envelope carries replacedBy on no_results error.
    fetchMock.mockImplementationOnce(
      async () => new Response(readFixture('hicp-manr-2026-en.json'), { status: 200 }),
    );
    await expect(
      service.queryDataset(
        'prc_hicp_manr',
        {},
        undefined,
        '2026-01',
        undefined,
        undefined,
        'EN',
        25,
        ctx,
      ),
    ).rejects.toMatchObject({
      data: { reason: 'no_results', replacedBy: 'prc_hicp_minr' },
    });

    // Empty Comext envelope carries no replacedBy.
    fetchMock.mockImplementationOnce(
      async () => new Response(readFixture('hicp-ds-045409-en.json'), { status: 200 }),
    );
    await expect(
      service.queryDataset(
        'DS-045409',
        {},
        undefined,
        '2026-01',
        undefined,
        undefined,
        'EN',
        25,
        ctx,
      ),
    ).rejects.toSatisfy(
      (err: McpError) => err.data?.reason === 'no_results' && !('replacedBy' in (err.data ?? {})),
    );
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('getDatasetMetadataUrl fetches ?references=none on miss, caches present/absent URLs, and maps 404/outage/cancellation (#139)', async () => {
    const service = svc();
    const ctx = createMockContext();

    // 1. Cold fetch populates StatusPart; second call hits cache with 0 extra fetches.
    fetchMock.mockResolvedValueOnce(
      new Response(readFixture('methodology/df-lfst-r-lfu3rt-none.xml'), { status: 200 }),
    );
    expect(await service.getDatasetMetadataUrl('lfst_r_lfu3rt', ctx)).toBe(
      'https://ec.europa.eu/eurostat/cache/metadata/en/reg_lmk_esms.htm',
    );
    expect(await service.getDatasetMetadataUrl('LFST_R_LFU3RT', ctx)).toBe(
      'https://ec.europa.eu/eurostat/cache/metadata/en/reg_lmk_esms.htm',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 2. Absent ESMS_HTML returns undefined and caches status (0 extra fetches on repeat).
    fetchMock.mockResolvedValueOnce(
      new Response(readFixture('methodology/df-nrg-d-cv-none.xml'), { status: 200 }),
    );
    expect(await service.getDatasetMetadataUrl('nrg_d_cv', ctx)).toBeUndefined();
    expect(await service.getDatasetMetadataUrl('NRG_D_CV', ctx)).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 3. 404 throws not_found and is not cached.
    fetchMock.mockResolvedValueOnce(new Response('Not found', { status: 404 }));
    await expect(service.getDatasetMetadataUrl('unknown_ds', ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'not_found', datasetCode: 'unknown_ds' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // 4. Malformed XML throws non-retryable upstream_fault and is not cached.
    fetchMock.mockResolvedValueOnce(new Response('<unclosed', { status: 200 }));
    await expect(service.getDatasetMetadataUrl('broken_ds', ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_fault', datasetCode: 'broken_ds', retryable: false },
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // 5. Pre-aborted caller cancels immediately with 0 fetches.
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      service.getDatasetMetadataUrl('lfst_r_lfu3rt', createMockContext({ signal: aborted.signal })),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('queryDataset tracks hasDefinitionDiffersFlag over all matched observations without matching CONF_STATUS (#139)', async () => {
    const service = svc();
    const ctx = createMockContext();

    // Live lfst_r_lfu3rt Spanish regions sample carries `bd` and `d` even past preview_limit: 1
    fetchMock.mockResolvedValueOnce(
      new Response(readFixture('methodology/lfst-r-lfu3rt-es-sample.json'), { status: 200 }),
    );
    const withD = await service.queryDataset(
      'lfst_r_lfu3rt',
      { geo: ['ES11'] },
      undefined,
      undefined,
      undefined,
      undefined,
      'EN',
      1,
      ctx,
    );
    expect(withD.observations).toHaveLength(1);
    expect(withD.hasDefinitionDiffersFlag).toBe(true);

    // Non-d flags (`p`, `|C`) leave hasDefinitionDiffersFlag omitted
    const nonDJson = JSON.stringify({
      id: ['geo', 'time'],
      size: [1, 2],
      dimension: {
        geo: { category: { index: { DE: 0 }, label: { DE: 'Germany' } } },
        time: {
          category: { index: { '2023': 0, '2024': 1 }, label: { '2023': '2023', '2024': '2024' } },
        },
      },
      value: { '0': 10, '1': null },
      status: { '0': 'p', '1': '|C' },
    });
    fetchMock.mockResolvedValueOnce(new Response(nonDJson, { status: 200 }));
    const withoutD = await service.queryDataset(
      'nama_10_gdp',
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      'EN',
      25,
      ctx,
    );
    expect(withoutD.hasDefinitionDiffersFlag).toBeUndefined();
  });

  it('queryDataset prefers UPDATE_DATA over top-level updated and falls back when UPDATE_DATA is absent (#133)', async () => {
    const service = svc();
    const ctx = createMockContext();

    // cei-gsr020-rawmat-gr.json has UPDATE_DATA 2023-05-12T23:00:00+0200 vs updated 2025-08-06T23:00:00+0200
    fetchMock.mockResolvedValueOnce(
      new Response(readFixture('cei-gsr020-rawmat-gr.json'), { status: 200 }),
    );
    const diverged = await service.queryDataset(
      'cei_gsr020',
      { rawmat: ['GR'] },
      undefined,
      undefined,
      undefined,
      undefined,
      'EN',
      25,
      ctx,
    );
    expect(diverged.lastUpdated).toBe('2023-05-12T23:00:00+0200');

    // urb-cpop1-de1001v-last1-excerpt.json omits UPDATE_DATA and falls back to trimmed top-level updated
    fetchMock.mockResolvedValueOnce(
      new Response(readFixture('urb-cpop1-de1001v-last1-excerpt.json'), { status: 200 }),
    );
    const fallback = await service.queryDataset(
      'urb_cpop1',
      {},
      undefined,
      undefined,
      undefined,
      1,
      'EN',
      25,
      ctx,
    );
    expect(fallback.lastUpdated).toBe('2026-10-29T23:00:00+0100');

    // Blank UPDATE_DATA date also falls back to trimmed top-level updated
    const blankUpdateData = JSON.stringify({
      id: ['geo', 'time'],
      size: [1, 1],
      updated: '  2026-04-01T11:00:00+0200  ',
      extension: {
        annotation: [{ type: 'UPDATE_DATA', date: '   ' }],
      },
      dimension: {
        geo: { category: { index: { DE: 0 }, label: { DE: 'Germany' } } },
        time: { category: { index: { '2025': 0 }, label: { '2025': '2025' } } },
      },
      value: { '0': 1 },
    });
    fetchMock.mockResolvedValueOnce(new Response(blankUpdateData, { status: 200 }));
    const blankFallback = await service.queryDataset(
      'blank_update_data',
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      'EN',
      25,
      ctx,
    );
    expect(blankFallback.lastUpdated).toBe('2026-04-01T11:00:00+0200');
  });

  it('queryDataset detects earlierRegions and overlappingEarlierRegions from observed cells with 0 extra requests (#134)', async () => {
    const service = svc();
    const ctx = createMockContext();

    // demo_r_d2jan NUTS 2 (2013–2023): 3 earlier versions (51 codes), 10 overlapping codes (no UK*)
    fetchMock.mockResolvedValueOnce(
      new Response(readFixture('demo-r-d2jan-nuts2-2013-2023.json'), { status: 200 }),
    );
    const nuts2 = await service.queryDataset(
      'demo_r_d2jan',
      { sex: ['T'], age: ['TOTAL'] },
      'nuts2',
      '2013',
      '2023',
      undefined,
      'EN',
      10,
      ctx,
    );
    expect(nuts2.earlierRegions?.map((g) => g.version)).toEqual([
      'NUTS 2016',
      'NUTS 2021',
      'statistical region 2016',
    ]);
    expect(nuts2.earlierRegions?.find((g) => g.version === 'NUTS 2016')?.codes).toEqual(['HR04']);
    expect(
      nuts2.earlierRegions?.find((g) => g.version === 'statistical region 2016')?.codes,
    ).toEqual(['NO01', 'NO03', 'NO04', 'NO05']);
    const nuts2021 = nuts2.earlierRegions?.find((g) => g.version === 'NUTS 2021')?.codes ?? [];
    expect(nuts2021).toContain('NL31');
    expect(nuts2021).toContain('NL33');
    expect(nuts2021).toContain('PT16');
    expect(nuts2021).toContain('PT17');
    expect(nuts2021).toContain('PT18');
    expect(nuts2021).toContain('UKC1');
    expect(nuts2021).toHaveLength(46);
    expect(nuts2.overlappingEarlierRegions).toEqual([
      'HR04',
      'NL31',
      'NL33',
      'NO01',
      'NO03',
      'NO04',
      'NO05',
      'PT16',
      'PT17',
      'PT18',
    ]);

    // tour_cap_nuts2 LT 2015-2016: LT00 (NUTS 2013) overlaps unmarked LT01/LT02
    fetchMock.mockResolvedValueOnce(
      new Response(readFixture('tour-cap-nuts2-lt-2015-2016.json'), { status: 200 }),
    );
    const lt = await service.queryDataset(
      'tour_cap_nuts2',
      {},
      'nuts2',
      '2015',
      '2016',
      undefined,
      'EN',
      10,
      ctx,
    );
    expect(lt.earlierRegions).toEqual([{ version: 'NUTS 2013', codes: ['LT00'] }]);
    expect(lt.overlappingEarlierRegions).toEqual(['LT00']);

    // Country slice and non-geo dataset omit earlierRegions
    fetchMock.mockResolvedValueOnce(
      new Response(readFixture('demo-r-d2jan-country-2013-2023.json'), { status: 200 }),
    );
    const country = await service.queryDataset(
      'demo_r_d2jan',
      { sex: ['T'], age: ['TOTAL'] },
      'country',
      '2013',
      '2023',
      undefined,
      'EN',
      10,
      ctx,
    );
    expect(country.earlierRegions).toBeUndefined();
    expect(country.overlappingEarlierRegions).toBeUndefined();

    fetchMock.mockResolvedValueOnce(
      new Response(readFixture('urb-cpop1-de1001v-last1-excerpt.json'), { status: 200 }),
    );
    const noGeo = await service.queryDataset(
      'urb_cpop1',
      {},
      undefined,
      undefined,
      undefined,
      1,
      'EN',
      10,
      ctx,
    );
    expect(noGeo.earlierRegions).toBeUndefined();

    // Unobserved marked geo code in category metadata is ignored; timeless dataset overlaps in one bucket
    const unobservedAndTimeless = JSON.stringify({
      id: ['geo'],
      size: [3],
      dimension: {
        geo: {
          category: {
            index: { HR02: 0, HR04: 1, NL31: 2 },
            label: {
              HR02: 'Panonska Hrvatska',
              HR04: 'Kontinentalna Hrvatska (NUTS 2016)',
              NL31: 'Utrecht (NUTS 2021)',
            },
          },
        },
      },
      // NL31 (index 2) has no cell in value or status
      value: { '0': 100, '1': 200 },
    });
    fetchMock.mockResolvedValueOnce(new Response(unobservedAndTimeless, { status: 200 }));
    const timeless = await service.queryDataset(
      'timeless_geo',
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      'EN',
      10,
      ctx,
    );
    expect(timeless.earlierRegions).toEqual([{ version: 'NUTS 2016', codes: ['HR04'] }]);
    expect(timeless.overlappingEarlierRegions).toEqual(['HR04']);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('getEarlierGeoRegionVersions decodes gzip and plain XML, caches 1 h via BoundedCache, isolates aborts, and never caches failures (#134)', async () => {
    vi.useFakeTimers();
    const service = svc();
    const ctx = createMockContext();
    const sampleXml = readFixture('codelist-geo-earlier-sample.xml');
    const gzipped = gzipSync(Buffer.from(sampleXml, 'utf8'));

    // 1. deadlineMs <= 0 when cold skips fetch
    expect(await service.getEarlierGeoRegionVersions(ctx, 0)).toEqual({ checked: false });
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // 2. Failures (HTTP 500, corrupt gzip, truncated XML) degrade to { checked: false } and are NOT cached
    fetchMock
      .mockResolvedValueOnce(new Response('err', { status: 500 }))
      .mockResolvedValueOnce(
        new Response(new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff]), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          '<s:Codelist><s:Code id="NL31"><c:Name xml:lang="en">Utrecht (NUTS 2021)</c:Name></s:Code>',
          {
            status: 200,
          },
        ),
      );
    expect(await service.getEarlierGeoRegionVersions(ctx)).toEqual({ checked: false });
    expect(await service.getEarlierGeoRegionVersions(ctx)).toEqual({ checked: false });
    expect(await service.getEarlierGeoRegionVersions(ctx)).toEqual({ checked: false });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // 3. Gzip response without Content-Encoding header decompresses and populates 1 h cache
    fetchMock.mockResolvedValueOnce(new Response(gzipped, { status: 200 }));
    const loaded = await service.getEarlierGeoRegionVersions(ctx);
    expect(loaded.checked).toBe(true);
    if (loaded.checked) {
      expect(loaded.versions.get('HR04')).toBe('NUTS 2016');
      expect(loaded.versions.get('FI16')).toBe('NUTS 1995');
      expect(loaded.versions.get('UKB')).toBe('NUTS 1995');
      expect(loaded.versions.get('HR01')).toBe('former statistical region');
      expect(loaded.versions.get('NO01')).toBe('statistical region 2016');
      expect(loaded.versions.has('DE')).toBe(false);
    }
    expect(String(fetchMock.mock.calls[3]?.[0])).toContain(
      '/sdmx/2.1/codelist/ESTAT/GEO/latest?compressed=true',
    );

    // 4. Warm hit costs 0 fetches even with deadlineMs = 0
    const cached = await service.getEarlierGeoRegionVersions(ctx, 0);
    expect(cached.checked).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // 5. After 1 h TTL expiry, refreshes (also accepts plain XML) and shares one fetch across concurrent callers
    vi.advanceTimersByTime(60 * 60 * 1000 + 1);
    let resolveFetch!: (res: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const abortA = new AbortController();
    const callerA = service.getEarlierGeoRegionVersions(
      createMockContext({ signal: abortA.signal }),
    );
    const callerB = service.getEarlierGeoRegionVersions(createMockContext());
    abortA.abort();
    await expect(callerA).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });

    // Caller A's abort did not fail Caller B's shared fetch
    resolveFetch(new Response(sampleXml, { status: 200 }));
    const resultB = await callerB;
    expect(resultB.checked).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(5);

    // 6. Pre-aborted caller rejects immediately even when cache is warm
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      service.getEarlierGeoRegionVersions(createMockContext({ signal: preAborted.signal })),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  });

  it('getEarlierGeoRegionVersions aborts an orphaned stalled fetch on last waiter timeout so the next call recovers immediately (#134)', async () => {
    vi.useFakeTimers();
    const service = svc();
    const sampleXml = readFixture('codelist-geo-earlier-sample.xml');

    // 1. Sole waiter hits a tighter deadline -> BoundedCache aborts the stalled fetch immediately
    let firstSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce((_url: unknown, init?: RequestInit) => {
      firstSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        firstSignal?.addEventListener(
          'abort',
          () => reject(firstSignal?.reason ?? new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      });
    });

    const call1 = service.getEarlierGeoRegionVersions(createMockContext(), 250);
    await vi.advanceTimersByTimeAsync(250);
    expect(await call1).toEqual({ checked: false });
    expect(firstSignal?.aborted).toBe(true);

    // Immediate Call 2 starts a fresh fetch and recovers without waiting out GEO_CODELIST_TIMEOUT_MS
    fetchMock.mockResolvedValueOnce(new Response(sampleXml, { status: 200 }));
    const call2 = await service.getEarlierGeoRegionVersions(createMockContext(), 250);
    expect(call2.checked).toBe(true);
    if (call2.checked) {
      expect(call2.versions.get('HR04')).toBe('NUTS 2016');
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 2. Concurrent Caller A hits tighter deadline while Caller B stays waiting -> fetch stays alive for B
    vi.advanceTimersByTime(60 * 60 * 1000 + 1);
    let sharedSignal: AbortSignal | undefined;
    let resolveShared!: (res: Response) => void;
    fetchMock.mockImplementationOnce((_url: unknown, init?: RequestInit) => {
      sharedSignal = init?.signal ?? undefined;
      return new Promise<Response>((resolve) => {
        resolveShared = resolve;
      });
    });

    const callerA = service.getEarlierGeoRegionVersions(createMockContext(), 250);
    const callerB = service.getEarlierGeoRegionVersions(createMockContext());
    await vi.advanceTimersByTimeAsync(250);
    expect(await callerA).toEqual({ checked: false });
    expect(sharedSignal?.aborted).toBe(false);

    resolveShared(new Response(sampleXml, { status: 200 }));
    const resultB = await callerB;
    expect(resultB.checked).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
