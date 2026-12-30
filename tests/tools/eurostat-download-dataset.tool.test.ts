/**
 * @fileoverview Tests for the eurostat_download_dataset tool — staging a bulk
 * download on a real canvas, the honest degradation when there is no canvas,
 * the preview/full-download split, and the mapping of SDMX faults onto the
 * declared error contract.
 * @module tests/tools/eurostat-download-dataset.tool.test
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import type { DataCanvas } from '@cyanheads/mcp-ts-core/canvas';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as serverConfig from '@/config/server-config.js';
import { eurostatDownloadDataset } from '@/mcp-server/tools/definitions/eurostat-download-dataset.tool.js';
import { eurostatQueryDataset } from '@/mcp-server/tools/definitions/eurostat-query-dataset.tool.js';
import { setCanvas } from '@/services/canvas-accessor.js';
import { withRealCanvas } from '../helpers/real-canvas.js';

// Only the accessors are replaced — the tool also imports the real column schema builder
// from the bulk service module, and a bare factory would blank it out.
vi.mock('@/services/eurostat-bulk/eurostat-bulk-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/eurostat-bulk/eurostat-bulk-service.js')>()),
  getEurostatBulkService: vi.fn(),
}));
vi.mock('@/services/eurostat-data/eurostat-data-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/eurostat-data/eurostat-data-service.js')>()),
  getEurostatDataService: vi.fn(),
}));

import {
  EurostatBulkService,
  getEurostatBulkService,
} from '@/services/eurostat-bulk/eurostat-bulk-service.js';
import type { BulkDownload, BulkRow, BulkStats } from '@/services/eurostat-bulk/types.js';
import {
  EurostatDataService,
  getEurostatDataService,
} from '@/services/eurostat-data/eurostat-data-service.js';
import {
  EARN_SES_ANNUAL_DIMENSIONS,
  sdmxDataStructureXml,
} from '../fixtures/eurostat-sdmx-metadata.js';

const DIMENSIONS = ['freq', 'unit', 'na_item', 'geo'];
const PERIODS = ['2022', '2023', '2024'];

function row(geo: string, time: string, value: number | null, flag: string | null = null): BulkRow {
  return {
    freq: 'A',
    unit: 'CP_MEUR',
    na_item: 'B1G',
    geo,
    time,
    obs_value: value,
    obs_flag: flag,
    obs_flag_label: flag === 'p' ? 'provisional' : null,
    conf_status: null,
    conf_status_label: null,
  };
}

/** A synthetic download of `count` geos × three periods, every third value missing. */
function makeRows(count: number): BulkRow[] {
  const rows: BulkRow[] = [];
  for (let g = 0; g < count; g++) {
    for (const period of PERIODS) {
      const n = rows.length;
      rows.push(row(`G${g}`, period, n % 3 === 0 ? null : n, n % 5 === 0 ? 'p' : null));
    }
  }
  return rows;
}

/**
 * Stand in for a started download. `stats` is filled in as the generator drains,
 * mirroring the service: nothing about the size of a chunked body is knowable
 * before it is consumed.
 */
function stubDownload(
  rows: BulkRow[],
  overrides: {
    budgetExceeded?: BulkStats['budgetExceeded'];
    bytesRead?: number;
    compressed?: boolean;
  } = {},
): BulkDownload {
  const download: BulkDownload = {
    header: { dimensions: DIMENSIONS, periods: PERIODS },
    url: 'https://ec.europa.eu/eurostat/api/dissemination/sdmx/2.1/data/nama_10_gdp?format=TSV',
    valueText: false,
    stats: {
      absentCellCount: 0,
      bytesRead: 0,
      budgetExceeded: false,
      compressed: false,
      rowCount: 0,
      missingCount: 0,
      periodsSeen: [],
    },
    rows: async function* () {
      for (const r of rows) {
        download.stats.rowCount++;
        if (r.obs_value === null) download.stats.missingCount++;
        yield r;
      }
      download.stats.periodsSeen = [...new Set(rows.map((r) => String(r.time)))].sort();
      download.stats.bytesRead = overrides.bytesRead ?? rows.length * 40;
      download.stats.budgetExceeded = overrides.budgetExceeded ?? false;
      download.stats.compressed = overrides.compressed ?? false;
    },
  };
  return download;
}

function mockDownload(download: BulkDownload): { startDownload: ReturnType<typeof vi.fn> } {
  const startDownload = vi.fn().mockResolvedValue(download);
  vi.mocked(getEurostatBulkService).mockReturnValue({ startDownload } as never);
  return { startDownload };
}

function mockDimensionOrder(order: string[] = DIMENSIONS): {
  getDatasetStatus: ReturnType<typeof vi.fn>;
  getDimensionOrder: ReturnType<typeof vi.fn>;
  getEarlierGeoRegionVersions: ReturnType<typeof vi.fn>;
} {
  const getDimensionOrder = vi.fn().mockResolvedValue(order);
  const getDatasetStatus = vi.fn().mockResolvedValue({ checked: true });
  const getEarlierGeoRegionVersions = vi
    .fn()
    .mockResolvedValue({ checked: true, versions: new Map() });
  vi.mocked(getEurostatDataService).mockReturnValue({
    getDimensionOrder,
    getDatasetStatus,
    getEarlierGeoRegionVersions,
  } as never);
  return { getDimensionOrder, getDatasetStatus, getEarlierGeoRegionVersions };
}

beforeEach(() => {
  vi.mocked(getEurostatDataService).mockReturnValue({
    getDatasetStatus: vi.fn().mockResolvedValue({ checked: true }),
    getEarlierGeoRegionVersions: vi.fn().mockResolvedValue({ checked: true, versions: new Map() }),
  } as never);
});

const parse = (input: Record<string, unknown>) =>
  eurostatDownloadDataset.input.parse({ dataset_code: 'nama_10_gdp', ...input });

const renderedText = (result: Parameters<NonNullable<typeof eurostatDownloadDataset.format>>[0]) =>
  eurostatDownloadDataset.format!(result)
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('');

describe('eurostatDownloadDataset — input schema', () => {
  it('bounds a large requested preview and preserves full counts and composed notices', async () => {
    const previousCanvas = withRealCanvas();
    setCanvas(undefined);
    try {
      mockDownload(stubDownload(makeRows(200), { budgetExceeded: 'bytes' }));
      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'nama_10_gdp',
        preview_limit: 1000,
      });
      expect(result.isError).not.toBe(true);
      const structured = result.structuredContent as {
        observations: BulkRow[];
        rowCount: number;
        notice: string;
      };
      expect(structured.observations).toHaveLength(500);
      expect(structured.rowCount).toBe(600);
      expect(structured.notice).toMatch(
        /preview_limit requested 1000; applied 500.*byte budget.*preview_limit=500.*without a dataframe canvas/s,
      );
      expect(structured.notice).not.toContain('preview_limit=1,000');
      const text = result.content.map((b) => ('text' in b ? b.text : '')).join('\n');
      expect(text).toContain(structured.notice);
      expect(text).toContain('G166');
    } finally {
      await previousCanvas.teardown();
    }
  });
  it('defaults filters to an empty map and preview_limit to 25', () => {
    const input = parse({});
    expect(input.filters).toEqual({});
    expect(input.preview_limit).toBe(25);
  });

  it('accepts an oversized positive preview_limit and rejects zero', () => {
    expect(parse({ preview_limit: 501 }).preview_limit).toBe(501);
    expect(() => parse({ preview_limit: 0 })).toThrow();
  });

  it('rejects an empty dataset_code', () => {
    expect(() => eurostatDownloadDataset.input.parse({ dataset_code: '' })).toThrow();
  });
});

describe('eurostatDownloadDataset — with a canvas', () => {
  let canvas: DataCanvas;
  let teardown: () => Promise<void>;

  beforeAll(() => {
    ({ canvas, teardown } = withRealCanvas());
  });
  afterAll(async () => {
    await teardown();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    setCanvas(canvas);
  });

  it('stages every downloaded row and names the table', async () => {
    const rows = makeRows(40);
    mockDownload(stubDownload(rows));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });

    const result = await eurostatDownloadDataset.handler(parse({ preview_limit: 10 }), ctx);

    expect(result.rowCount).toBe(rows.length);
    expect(result.stagedRowCount).toBe(rows.length);
    expect(result.tableName).toMatch(/^df_[0-9a-f]{8}$/);
    expect(result.canvasId).toBeTruthy();
  });

  it('guides callers to describe the staged table before querying it on both response paths', async () => {
    mockDownload(stubDownload(makeRows(4)));

    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'nama_10_gdp',
      preview_limit: 3,
    });

    expect(result.structuredContent).toMatchObject({
      tableName: expect.stringMatching(/^df_[0-9a-f]{8}$/),
      notice: expect.stringMatching(/eurostat_dataframe_describe.*eurostat_dataframe_query/i),
    });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toMatch(/eurostat_dataframe_describe.*eurostat_dataframe_query/is);
  });

  it('counts the rows shown, not the download, in the hoist header of a staged result (#86)', async () => {
    mockDownload(stubDownload(makeRows(4)));

    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'nama_10_gdp',
      preview_limit: 3,
    });

    expect(result.structuredContent).toMatchObject({
      rowCount: 12,
      stagedRowCount: 12,
      tableName: expect.stringMatching(/^df_[0-9a-f]{8}$/),
    });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text.split('\n')).toContain(
      '**Same in all 3 rows shown:** freq=A | unit=CP_MEUR | na_item=B1G | geo=G0',
    );
  });

  it('returns a preview that is a prefix of the staged table, not a sample', async () => {
    const rows = makeRows(40);
    mockDownload(stubDownload(rows));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });

    const result = await eurostatDownloadDataset.handler(parse({ preview_limit: 7 }), ctx);
    expect(result.observations).toHaveLength(7);

    const instance = await canvas.acquire(result.canvasId, ctx);
    const staged = await instance.query(
      `SELECT geo, time, obs_value FROM ${result.tableName} LIMIT 7`,
    );
    expect(staged.rows.map((r) => [r.geo, r.time])).toEqual(
      result.observations.map((r) => [r.geo, r.time]),
    );
  });

  it('declares the column schema rather than letting an integer prefix infer BIGINT', async () => {
    mockDownload(stubDownload(makeRows(5)));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });
    const result = await eurostatDownloadDataset.handler(parse({}), ctx);

    const instance = await canvas.acquire(result.canvasId, ctx);
    const [table] = await instance.describe(
      result.tableName ? { tableName: result.tableName } : {},
    );
    expect(table?.columns.map((c) => c.name)).toEqual([
      ...DIMENSIONS,
      'time',
      'obs_value',
      'obs_flag',
      'obs_flag_label',
      'conf_status',
      'conf_status_label',
    ]);
    expect(table?.columns.find((c) => c.name === 'obs_value')?.type).toBe('DOUBLE');
  });

  it('stages onto an existing canvas when canvas_id is passed back', async () => {
    mockDownload(stubDownload(makeRows(3)));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });
    const first = await eurostatDownloadDataset.handler(parse({}), ctx);

    mockDownload(stubDownload(makeRows(3)));
    const second = await eurostatDownloadDataset.handler(
      parse({ canvas_id: first.canvasId }),
      createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' }),
    );

    expect(second.canvasId).toBe(first.canvasId);
    const instance = await canvas.acquire(first.canvasId, ctx);
    const names = (await instance.describe()).map((t) => t.name);
    expect(names).toContain(first.tableName);
    expect(names).toContain(second.tableName);
  });

  it('reports the counters the whole download produced, not the preview', async () => {
    const rows = makeRows(20);
    mockDownload(stubDownload(rows));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });

    const result = await eurostatDownloadDataset.handler(parse({ preview_limit: 3 }), ctx);
    expect(result.observations).toHaveLength(3);
    expect(result.rowCount).toBe(60);
    expect(result.missingCount).toBe(rows.filter((r) => r.obs_value === null).length);
    expect(result.periodRange).toEqual({ start: '2022', end: '2024' });
  });

  it('discloses a short inline preview in the notice and the total, never as truncated (#49)', async () => {
    mockDownload(stubDownload(makeRows(4)));
    setCanvas(undefined);

    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'nama_10_gdp',
      preview_limit: 3,
    });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).not.toHaveProperty('truncated');
    expect(structured).not.toHaveProperty('shown');
    expect(structured).not.toHaveProperty('cap');
    expect(structured).toMatchObject({
      rowCount: 12,
      totalCount: 12,
      budgetExceeded: false,
      notice: expect.stringContaining(
        'preview_limit=3 returns the first 3 of 12 downloaded rows inline',
      ),
    });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).not.toMatch(/\*\*(truncated|shown|cap):\*\*/);
    expect(text).toContain('**12 total**');
    expect(text).toContain('preview_limit=3 returns the first 3 of 12 downloaded rows inline');
  });

  it('adds no preview sentence when the preview holds every row, and still reports the total', async () => {
    mockDownload(stubDownload(makeRows(1)));

    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'nama_10_gdp',
      preview_limit: 3,
    });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({ rowCount: 3, totalCount: 3 });
    expect(structured).not.toHaveProperty('truncated');
    expect(structured.notice).not.toContain('preview_limit');
  });

  it('surfaces a budget-truncated download as a flag plus a notice naming the budget, not its variable', async () => {
    mockDownload(stubDownload(makeRows(5), { budgetExceeded: 'bytes', bytesRead: 52_428_912 }));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });

    const result = await eurostatDownloadDataset.handler(parse({}), ctx);
    expect(result.budgetExceeded).toBe(true);
    expect(result.bytesRead).toBe(52_428_912);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('byte budget');
    expect(notice).toContain('Add dimension filters or a since_period/until_period range');
    expect(notice).not.toContain('EUROSTAT_');
  });

  it('composes staged guidance with byte-budget and inline-preview disclosure', async () => {
    mockDownload(stubDownload(makeRows(5), { budgetExceeded: 'bytes', bytesRead: 52_428_912 }));

    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'nama_10_gdp',
      preview_limit: 3,
    });

    expect(result.structuredContent).toMatchObject({
      budgetExceeded: true,
      rowCount: 15,
      totalCount: 15,
      notice: expect.stringMatching(
        /byte budget.*preview_limit=3 returns the first 3 of 15 downloaded rows inline.*eurostat_dataframe_describe.*eurostat_dataframe_query/is,
      ),
    });
    expect(result.structuredContent).not.toHaveProperty('truncated');
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).not.toContain('**truncated:**');
    expect(text).toContain('**15 total**');
    expect(text).not.toContain('EUROSTAT_');
    expect(text).toMatch(
      /byte budget.*preview_limit=3 returns the first 3 of 15.*eurostat_dataframe_describe.*eurostat_dataframe_query/is,
    );
  });

  it('keeps the no-canvas sentence after the budget and preview sentences', async () => {
    setCanvas(undefined);
    mockDownload(stubDownload(makeRows(5), { budgetExceeded: 'bytes', bytesRead: 52_428_912 }));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });
    await eurostatDownloadDataset.handler(parse({ preview_limit: 3 }), ctx);
    expect(getEnrichment(ctx).notice).toMatch(
      /^The byte budget stopped.*preview_limit=3 returns the first 3 of 15 downloaded rows inline.*without a dataframe canvas.*other 12 were counted and discarded/s,
    );
    expect(getEnrichment(ctx).totalCount).toBe(15);
  });

  it('reports a gzip-compressed body as compressed', async () => {
    mockDownload(stubDownload(makeRows(2), { compressed: true }));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });
    const result = await eurostatDownloadDataset.handler(parse({}), ctx);
    expect(result.compressed).toBe(true);
  });

  it('says nothing about the budget when the download completed', async () => {
    mockDownload(stubDownload(makeRows(2)));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });
    await eurostatDownloadDataset.handler(parse({}), ctx);
    expect(getEnrichment(ctx).notice).not.toContain('byte budget');
  });

  it('echoes the request it actually sent, dropping empty filter arrays', async () => {
    mockDimensionOrder();
    mockDownload(stubDownload(makeRows(2)));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });

    await eurostatDownloadDataset.handler(
      parse({ filters: { geo: ['AT'], unit: [] }, since_period: ' 2022 ', until_period: '2024' }),
      ctx,
    );

    expect(getEnrichment(ctx).appliedQuery).toMatchObject({
      filters: { geo: ['AT'] },
      sincePeriod: '2022',
      untilPeriod: '2024',
    });
  });

  it('reads the dimension order only when a filter needs a positional key', async () => {
    const { getDimensionOrder } = mockDimensionOrder();
    mockDownload(stubDownload(makeRows(2)));
    await eurostatDownloadDataset.handler(
      parse({}),
      createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' }),
    );
    expect(getDimensionOrder).not.toHaveBeenCalled();

    mockDownload(stubDownload(makeRows(2)));
    await eurostatDownloadDataset.handler(
      parse({ filters: { geo: ['AT'] } }),
      createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' }),
    );
    // The third argument, the read's deadline, is pinned by the time-budget tests (#108).
    expect(getDimensionOrder).toHaveBeenCalledWith(
      'nama_10_gdp',
      expect.anything(),
      expect.any(Number),
    );
  });

  it('passes the resolved dimension order through to the service', async () => {
    mockDimensionOrder();
    const { startDownload } = mockDownload(stubDownload(makeRows(2)));
    await eurostatDownloadDataset.handler(
      parse({ filters: { geo: ['AT', 'DE'] }, since_period: '2022' }),
      createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' }),
    );
    expect(startDownload).toHaveBeenCalledWith(
      'nama_10_gdp',
      DIMENSIONS,
      { geo: ['AT', 'DE'] },
      '2022',
      undefined,
      expect.anything(),
      // When the call began, which the download's time budget counts from (#108).
      expect.any(Number),
    );
  });

  it('fails a download that carried no observations', async () => {
    mockDownload(stubDownload([]));
    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'nama_10_gdp',
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'no_results', recovery: { hint: expect.any(String) } },
      },
    });
    expect(result.content).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining('Recovery:') }),
    );
  });
});

describe('eurostatDownloadDataset — without a canvas', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setCanvas(undefined);
  });

  it('stages nothing and says so rather than reporting a table', async () => {
    mockDownload(stubDownload(makeRows(20)));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });

    const result = await eurostatDownloadDataset.handler(parse({ preview_limit: 5 }), ctx);

    expect(result.tableName).toBeUndefined();
    expect(result.canvasId).toBeUndefined();
    expect(result.stagedRowCount).toBeUndefined();
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('This deployment runs without a dataframe canvas');
    expect(notice).not.toContain('CANVAS_PROVIDER_TYPE');
  });

  it('still drains the download so the counters describe it, not the preview', async () => {
    mockDownload(stubDownload(makeRows(20)));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });

    const result = await eurostatDownloadDataset.handler(parse({ preview_limit: 5 }), ctx);

    expect(result.observations).toHaveLength(5);
    expect(result.rowCount).toBe(60);
    expect(result.periodRange).toEqual({ start: '2022', end: '2024' });
  });

  it('names how many rows were counted and discarded', async () => {
    mockDownload(stubDownload(makeRows(10)));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });
    await eurostatDownloadDataset.handler(parse({ preview_limit: 4 }), ctx);
    expect(getEnrichment(ctx).notice as string).toContain('26');
  });

  /**
   * The no-canvas sentence must not send the caller to a narrower query when the rows
   * already fit inline: either they all came back, or preview_limit can reach them.
   */
  it('says every row came back when the preview holds the whole download', async () => {
    mockDownload(stubDownload(makeRows(2)));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });
    await eurostatDownloadDataset.handler(parse({ preview_limit: 6 }), ctx);
    expect(getEnrichment(ctx).notice).toBe(
      'This deployment runs without a dataframe canvas, so nothing was staged; all 6 downloaded rows are returned inline.',
    );
  });

  it('points at preview_limit rather than a narrower query when the download fits under its maximum', async () => {
    mockDownload(stubDownload(makeRows(10)));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });
    await eurostatDownloadDataset.handler(parse({ preview_limit: 4 }), ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain(
      'only the 4 rows returned inline are retained, and the other 26 were counted and discarded. Raise preview_limit to 30 to return every one inline.',
    );
    expect(notice).not.toContain('small enough to return whole');
  });

  it('suggests a narrower query only when the download exceeds what preview_limit can return', async () => {
    mockDownload(stubDownload(makeRows(200)));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });
    await eurostatDownloadDataset.handler(parse({}), ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain(
      'only the 25 rows returned inline are retained, and the other 575 were counted and discarded. Use eurostat_query_dataset with dimension filters to fetch a slice small enough to return whole.',
    );
    expect(notice).not.toContain('Raise preview_limit');
  });

  it('carries both the budget notice and the no-canvas notice when both apply', async () => {
    mockDownload(stubDownload(makeRows(10), { budgetExceeded: 'bytes' }));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });
    await eurostatDownloadDataset.handler(parse({}), ctx);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('byte budget');
    expect(notice).toContain('without a dataframe canvas');
  });

  it('never advertises dataframe tools when the canvas is disabled', async () => {
    mockDownload(stubDownload(makeRows(4), { budgetExceeded: 'bytes' }));
    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'nama_10_gdp',
      preview_limit: 3,
    });

    const structuredText = JSON.stringify(result.structuredContent);
    const contentText = result.content
      .map((block) => ('text' in block ? block.text : ''))
      .join('\n');
    expect(structuredText).not.toContain('eurostat_dataframe_describe');
    expect(structuredText).not.toContain('eurostat_dataframe_query');
    expect(contentText).not.toContain('eurostat_dataframe_describe');
    expect(contentText).not.toContain('eurostat_dataframe_query');
  });
});

describe('eurostatDownloadDataset — error contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setCanvas(undefined);
  });

  const cases: Array<[string, string, JsonRpcErrorCode]> = [
    ['not_found', 'not_found', JsonRpcErrorCode.NotFound],
    ['invalid_dimension', 'invalid_dimension', JsonRpcErrorCode.ValidationError],
    ['filter_arity', 'filter_arity', JsonRpcErrorCode.ValidationError],
    ['invalid_period', 'invalid_period', JsonRpcErrorCode.ValidationError],
    ['async_queued', 'async_queued', JsonRpcErrorCode.ServiceUnavailable],
    ['upstream_fault', 'upstream_fault', JsonRpcErrorCode.ServiceUnavailable],
  ];

  for (const [label, reason, code] of cases) {
    it(`maps a service ${label} failure onto the declared contract with a recovery hint`, async () => {
      vi.mocked(getEurostatBulkService).mockReturnValue({
        startDownload: vi
          .fn()
          .mockRejectedValue(
            new McpError(JsonRpcErrorCode.InternalError, `upstream said ${label}`, { reason }),
          ),
      } as never);
      const ctx = createMockContext({
        errors: eurostatDownloadDataset.errors,
        tenantId: 'default',
      });

      try {
        await eurostatDownloadDataset.handler(parse({}), ctx);
        expect.unreachable('expected a throw');
      } catch (err) {
        expect((err as McpError).code).toBe(code);
        expect((err as McpError).data).toMatchObject({ reason });
        const hint = ((err as McpError).data as { recovery?: { hint?: string } }).recovery?.hint;
        expect(hint).toBeTruthy();
        expect(hint).toContain('nama_10_gdp');
      }
    });
  }

  it('maps a download past its time budget onto the declared Timeout with its timings and a narrowing hint', async () => {
    vi.mocked(getEurostatBulkService).mockReturnValue({
      startDownload: vi.fn().mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.Timeout,
          'The download of "nama_10_gdp" ran out of its 55000ms time budget before the first row arrived.',
          {
            reason: 'retry_deadline_exceeded',
            deadlineMs: 55_000,
            elapsedMs: 55_012,
          },
        ),
      ),
    } as never);
    const result = await runToolContract(eurostatDownloadDataset, { dataset_code: 'nama_10_gdp' });

    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.Timeout,
        data: {
          reason: 'retry_deadline_exceeded',
          deadlineMs: 55_000,
          elapsedMs: 55_012,
          recovery: { hint: expect.stringContaining('"nama_10_gdp"') },
        },
      },
    });
    const hint = (result.structuredContent as { error: { data: { recovery: { hint: string } } } })
      .error.data.recovery.hint;
    expect(hint).toContain("read no row within this call's time budget");
    // The budget can run out on an outage as well as on a heavy request: both routes.
    expect(hint).toContain('Retry in a few minutes, or narrow it');
    expect(hint).toContain('since_period/until_period');
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain(`Recovery: ${hint}`);
  });

  it('names the structure read when the deadline cut the read a filtered download needs', async () => {
    vi.mocked(getEurostatDataService).mockReturnValue({
      getDimensionOrder: vi.fn().mockRejectedValue(
        new McpError(JsonRpcErrorCode.Timeout, 'deadline', {
          reason: 'retry_deadline_exceeded',
          deadlineMs: 30_000,
          elapsedMs: 30_105,
        }),
      ),
    } as never);
    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'nama_10_gdp',
      filters: { geo: ['DE'] },
    });

    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'retry_deadline_exceeded', deadlineMs: 30_000 },
      },
    });
    const hint = (result.structuredContent as { error: { data: { recovery: { hint: string } } } })
      .error.data.recovery.hint;
    expect(hint).toContain('SDMX structure endpoint');
    expect(hint).toContain('eurostat_query_dataset');
    expect(hint).not.toContain('time budget');
  });

  it('counts a dimension whose values are all blank as unfiltered in the too-large hint (#61)', async () => {
    mockDimensionOrder();
    vi.mocked(getEurostatBulkService).mockReturnValue({
      startDownload: vi.fn().mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'too big', {
          reason: 'extraction_too_big',
        }),
      ),
    } as never);
    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'nama_10_gdp',
      filters: { unit: ['CP_MEUR'], geo: [''] },
    });
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'extraction_too_big',
          recovery: { hint: expect.stringContaining('Filter on freq, na_item, geo —') },
        },
      },
    });
  });

  it('lets an unmodelled failure bubble unchanged', async () => {
    const raw = new McpError(JsonRpcErrorCode.Timeout, 'request timed out');
    vi.mocked(getEurostatBulkService).mockReturnValue({
      startDownload: vi.fn().mockRejectedValue(raw),
    } as never);
    await expect(
      eurostatDownloadDataset.handler(
        parse({}),
        createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' }),
      ),
    ).rejects.toBe(raw);
  });

  it('maps a failure raised while resolving the dimension order', async () => {
    vi.mocked(getEurostatDataService).mockReturnValue({
      getDimensionOrder: vi
        .fn()
        .mockRejectedValue(
          new McpError(JsonRpcErrorCode.NotFound, 'no such dataset', { reason: 'not_found' }),
        ),
    } as never);
    await expect(
      eurostatDownloadDataset.handler(
        parse({ filters: { geo: ['AT'] } }),
        createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' }),
      ),
    ).rejects.toMatchObject({ data: { reason: 'not_found' } });
  });
});

describe('eurostatDownloadDataset — format()', () => {
  const result = {
    datasetCode: 'nama_10_gdp',
    dimensionsUsed: DIMENSIONS,
    rowCount: 120,
    missingCount: 7,
    absentCellCount: 3,
    periodRange: { start: '2022', end: '2024' },
    bytesRead: 4096,
    compressed: true,
    budgetExceeded: false,
    observations: [row('AT', '2022', 402767.1), row('DE', '2022', null, 'p')],
    canvasId: 'cv_1',
    tableName: 'df_abcd1234',
    stagedRowCount: 120,
  };

  it('renders every output field into content[]', () => {
    const text = renderedText(result);
    for (const fragment of [
      'nama_10_gdp',
      '120',
      '7',
      '2022',
      '2024',
      '4096',
      'df_abcd1234',
      'cv_1',
      'freq, unit, na_item, geo',
    ]) {
      expect(text).toContain(fragment);
    }
    expect(text).toMatch(/eurostat_dataframe_describe.*eurostat_dataframe_query/is);
  });

  it('renders the row, missing and absent counts on one line (#90)', () => {
    expect(renderedText(result)).toContain(
      '**Rows:** 120 (7 missing) | **Absent cells:** 3 | **Period:** 2022 – 2024',
    );
  });

  it('renders a missing value as NULL rather than a blank', () => {
    const text = renderedText(result);
    expect(text).toContain('obs_value=NULL');
  });

  it('says nothing was staged when there is no table', () => {
    const text = renderedText({
      ...result,
      canvasId: undefined,
      tableName: undefined,
      stagedRowCount: undefined,
    });
    expect(text).toContain('without a dataframe canvas');
  });

  it('marks a budget-truncated download in the rendered text', () => {
    const text = renderedText({ ...result, budgetExceeded: true });
    expect(text).toContain('not all of it');
  });

  it('says no row carries an observation instead of rendering a blank period range', () => {
    const text = renderedText({ ...result, periodRange: {} });
    expect(text).toContain('**Period:** none — no row carries an observation');
    expect(text).not.toContain('not reported by Eurostat');
  });
});

describe('eurostatDownloadDataset — notice text when the preview holds every row', () => {
  let canvas: DataCanvas;
  let teardown: () => Promise<void>;

  beforeAll(() => {
    ({ canvas, teardown } = withRealCanvas());
  });
  afterAll(async () => {
    await teardown();
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const BUDGET_TEXT =
    'The byte budget stopped this transfer after 52,428,912 bytes, so these 6 rows are the start of "nama_10_gdp" and not all of it. Add dimension filters or a since_period/until_period range to fit the dataset inside the budget.';

  it('carries the staged sentence alone for a complete download', async () => {
    setCanvas(canvas);
    mockDownload(stubDownload(makeRows(2)));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });
    const result = await eurostatDownloadDataset.handler(parse({ preview_limit: 6 }), ctx);
    expect(getEnrichment(ctx).notice).toBe(
      `All 6 downloaded rows are staged as table \`${result.tableName}\` on canvas \`${result.canvasId}\`. Call eurostat_dataframe_describe with that canvas_id first to confirm the table and columns, then call eurostat_dataframe_query.`,
    );
  });

  it('puts the budget sentence ahead of the staged sentence', async () => {
    setCanvas(canvas);
    mockDownload(stubDownload(makeRows(2), { budgetExceeded: 'bytes', bytesRead: 52_428_912 }));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });
    const result = await eurostatDownloadDataset.handler(parse({ preview_limit: 6 }), ctx);
    expect(getEnrichment(ctx).notice).toBe(
      `${BUDGET_TEXT} All 6 downloaded rows are staged as table \`${result.tableName}\` on canvas \`${result.canvasId}\`. Call eurostat_dataframe_describe with that canvas_id first to confirm the table and columns, then call eurostat_dataframe_query.`,
    );
  });

  it('puts the budget sentence ahead of the no-canvas sentence', async () => {
    setCanvas(undefined);
    mockDownload(stubDownload(makeRows(2), { budgetExceeded: 'bytes', bytesRead: 52_428_912 }));
    const ctx = createMockContext({ errors: eurostatDownloadDataset.errors, tenantId: 'default' });
    await eurostatDownloadDataset.handler(parse({ preview_limit: 6 }), ctx);
    expect(getEnrichment(ctx).notice).toBe(
      `${BUDGET_TEXT} This deployment runs without a dataframe canvas, so nothing was staged; all 6 downloaded rows are returned inline.`,
    );
  });

  it('names the table and canvas as code spans, so an ID edged with "_" reads back exactly', async () => {
    // Canvas IDs draw on [A-Za-z0-9_-]; quoted in prose, `_abcdefgh_` parses as emphasis.
    const canvasId = '_abcdefgh_';
    setCanvas({
      acquire: async () => ({
        canvasId,
        registerTable: async (tableName: string, rows: AsyncIterable<BulkRow>) => {
          let rowCount = 0;
          for await (const _row of rows) rowCount++;
          return { tableName, rowCount };
        },
      }),
    } as unknown as DataCanvas);
    mockDownload(stubDownload(makeRows(2)));
    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'nama_10_gdp',
    });
    const content = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    // The notice's sentence, not format()'s **Staged:** line. A code span's content is
    // literal, so the text between its backticks is what a parse reads back.
    const staged = /rows are staged as table `([^`]+)` on canvas `([^`]+)`/.exec(content);
    const { tableName } = result.structuredContent as { tableName: string };
    expect(staged?.slice(1)).toEqual([tableName, canvasId]);
    expect(content).not.toContain(`"${canvasId}"`);
  });
});

// ---------------------------------------------------------------------------
// Period inputs and SDMX faults on the real bulk service — fetch is stubbed, so the
// request builder, the fault classifier, and the tool's contract mapping all run.
// ---------------------------------------------------------------------------

/** A two-period `une_rt_m` slice as the SDMX TSV endpoint serves it. */
const UNE_TSV =
  'freq,s_adj,age,unit,sex,geo\\TIME_PERIOD\t2026-06 \t2026-07 \r\n' +
  'M,SA,TOTAL,PC_ACT,T,DE\t3.8 \t3.9 \r\n';

const soapFault = (code: string, text: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?><S:Fault xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><faultcode>${code}</faultcode><faultstring>${text}</faultstring></S:Fault>`;

/** Any fetch a test did not arrange fails loudly instead of returning undefined. */
const unmockedFetch = async (input: unknown): Promise<Response> => {
  throw new Error(`Unmocked fetch: ${String(input)}`);
};

// ---------------------------------------------------------------------------
// Single-valued dimension columns in content[] (#86). The rebuild parses the rendered
// text back and compares it with structuredContent: format-parity's synthetic row
// never reaches the hoisted path. hoistDimensions is tabled in the query tool's tests.
// ---------------------------------------------------------------------------

describe('eurostatDownloadDataset — single-valued dimension columns in content[] (#86)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(getEurostatBulkService).mockReturnValue(
      new EurostatBulkService({} as never, {} as never),
    );
    setCanvas(undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const MEASURES = ['obs_value', 'obs_flag', 'obs_flag_label', 'conf_status', 'conf_status_label'];
  const DS_MEASURES = ['obs_value', 'obs_value_text', ...MEASURES.slice(1)];

  const parseColumns = (columns: string): Array<readonly [string, string]> =>
    columns
      .split(' | ')
      .filter((cell) => cell !== '')
      .map((cell) => {
        const equals = cell.indexOf('=');
        return [cell.slice(0, equals), cell.slice(equals + 1)];
      });

  const headerColumns = (text: string): string | undefined =>
    text
      .split('\n')
      .map((line) => /^\*\*Same in all \d+ rows shown:\*\* (.*)$/.exec(line))
      .find((match) => match)?.[1];

  const rowLines = (text: string) =>
    text.split('\n').filter((line) => /(^| \| )obs_value=/.test(line));

  /** Every column of every row, read back from the header and that row's line alone. */
  function rebuild(text: string): BulkRow[] {
    const shared = parseColumns(headerColumns(text) ?? '');
    return rowLines(text).map((line) =>
      Object.fromEntries(
        [...shared, ...parseColumns(line)].map(([column, value]) => [
          column,
          value === 'NULL' ? null : column === 'obs_value' ? Number(value) : value,
        ]),
      ),
    );
  }

  /** The row section: what follows the `## First N rows` heading line. */
  const rowSection = (text: string) => text.slice(text.indexOf('\n', text.indexOf('## First')) + 1);

  const payload = (observations: BulkRow[]) => ({
    datasetCode: 'nama_10_gdp',
    dimensionsUsed: DIMENSIONS,
    rowCount: observations.length,
    missingCount: 0,
    absentCellCount: 0,
    periodRange: { start: '2022', end: '2023' },
    bytesRead: 4096,
    compressed: false,
    budgetExceeded: false,
    observations,
  });

  describe('what stays as it was', () => {
    it('renders a single row with every column on it', () => {
      expect(rowSection(renderedText(payload([row('AT', '2022', 402767.1)])))).toBe(
        'freq=A | unit=CP_MEUR | na_item=B1G | geo=AT | time=2022 | obs_value=402767.1 | obs_flag=NULL | obs_flag_label=NULL | conf_status=NULL | conf_status_label=NULL',
      );
    });

    it('renders rows sharing no dimension column with every column on each row', () => {
      const text = renderedText(
        payload([
          row('AT', '2022', 1),
          { ...row('DE', '2023', 2), freq: 'Q', unit: 'PC_GDP', na_item: 'B1GQ' },
        ]),
      );
      expect(rowSection(text)).toBe(
        'freq=A | unit=CP_MEUR | na_item=B1G | geo=AT | time=2022 | obs_value=1 | obs_flag=NULL | obs_flag_label=NULL | conf_status=NULL | conf_status_label=NULL\nfreq=Q | unit=PC_GDP | na_item=B1GQ | geo=DE | time=2023 | obs_value=2 | obs_flag=NULL | obs_flag_label=NULL | conf_status=NULL | conf_status_label=NULL',
      );
    });

    it('renders an empty preview with no header', () => {
      expect(renderedText(payload([]))).not.toContain('rows shown');
    });
  });

  const fixture = (name: string) =>
    readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

  const REAL_DOWNLOADS = [
    {
      name: 'DS-059358, text values and confidential cells over one period',
      body: () => fixture('comext/ds-059358-de-2022.tsv'),
      datasetCode: 'DS-059358',
      count: 58,
      hoisted: ['freq', 'reporter', 'time'],
      columns: ['product', 'indicators', ...DS_MEASURES],
      sha256: 'a36fc6ca21bfd588d8bbdb9afdc594c8774458480ba47fa023811dcbc81a25a5',
    },
    {
      name: 'DS-045409, products and months varying',
      body: () => fixture('comext/ds-045409-de-us-m-2026-06-07.tsv'),
      datasetCode: 'DS-045409',
      count: 6,
      hoisted: ['freq', 'reporter', 'partner', 'flow', 'indicators'],
      columns: ['product', 'time', ...DS_MEASURES],
      sha256: '9cbcd377199c7c6518de4ab10234448c02c65d9730bac97434e2e150f0878388',
    },
    {
      name: 'nama_10_gdp, a flagged provisional value',
      // Captured whole, CRLF line ends and padded cells included.
      body: () =>
        'freq,unit,na_item,geo\\TIME_PERIOD\t2022 \t2023 \r\nA,CP_MEUR,B1GQ,DE\t4010630.0 \t4254930.0 p\r\n',
      datasetCode: 'nama_10_gdp',
      count: 2,
      hoisted: ['freq', 'unit', 'na_item', 'geo'],
      columns: ['time', ...MEASURES],
      sha256: '41ee8044906b1f2246323a2ef2c980d83577bd92471aa2597ca4133b399061cd',
    },
  ];

  for (const { name, body, datasetCode, count, hoisted, columns, sha256 } of REAL_DOWNLOADS) {
    describe(name, () => {
      const call = async () => {
        fetchMock.mockImplementation(async () => new Response(body(), { status: 200 }));
        const result = await runToolContract(eurostatDownloadDataset, {
          dataset_code: datasetCode,
          preview_limit: 500,
        });
        expect(result.isError).not.toBe(true);
        const structured = result.structuredContent as { observations: BulkRow[] };
        expect(structured.observations).toHaveLength(count);
        const text = result.content.map((b) => ('text' in b ? b.text : '')).join('\n');
        return { structured, text };
      };

      it('rebuilds every row from the header and its line', async () => {
        const { structured, text } = await call();
        expect(rebuild(text)).toStrictEqual(structured.observations);
        expect(rebuild(renderedText(structured as never))).toStrictEqual(structured.observations);
      });

      it('lists the single-valued dimension columns once and keeps the rest on each row', async () => {
        const { text } = await call();
        expect(parseColumns(headerColumns(text) ?? '').map(([column]) => column)).toEqual(hoisted);
        expect(text).toContain(`**Same in all ${count} rows shown:**`);
        expect(rowLines(text)).toHaveLength(count);
        for (const line of rowLines(text)) {
          expect(parseColumns(line).map(([column]) => column)).toEqual(columns);
        }
      });

      it('leaves structuredContent untouched', async () => {
        const { structured } = await call();
        const digest = createHash('sha256').update(JSON.stringify(structured.observations));
        expect(digest.digest('hex')).toBe(sha256);
      });
    });
  }

  it('hoists a dimension the preview shows one value of, stating it only of the rows shown', async () => {
    fetchMock.mockImplementation(
      async () => new Response(fixture('comext/ds-059358-de-2022.tsv'), { status: 200 }),
    );
    const call = async (preview_limit: number) => {
      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'DS-059358',
        preview_limit,
      });
      return result.content.map((b) => ('text' in b ? b.text : '')).join('\n');
    };

    const whole = await call(500);
    expect(headerColumns(whole)).not.toContain('product=');

    const preview = await call(3);
    expect(preview).toContain('## First 3 rows (`observations`)');
    const named = preview.split('\n').filter((line) => line.includes('product=20143420'));
    expect(named).toHaveLength(1);
    expect(named[0]).toMatch(/^\*\*Same in all 3 rows shown:\*\* .*product=20143420/);
  });

  it('hoists a constant time column, which dimensionsUsed does not list', () => {
    const text = renderedText(payload([row('AT', '2022', 1), row('DE', '2022', 2)]));
    expect(headerColumns(text)).toBe('freq=A | unit=CP_MEUR | na_item=B1G | time=2022');
    expect(rowLines(text)[0]).toMatch(/^geo=AT \| obs_value=1 \| /);
  });

  it('keeps the value and flag columns on every row, however constant', () => {
    const flagged = {
      ...row('AT', '2022', 7, 'p'),
      conf_status: 'C',
      conf_status_label: 'confidential',
    };
    const text = renderedText(payload([flagged, { ...flagged, geo: 'DE' }]));
    expect(headerColumns(text)).toBe('freq=A | unit=CP_MEUR | na_item=B1G | time=2022');
    for (const line of rowLines(text)) {
      expect(line).toContain(
        ' | obs_value=7 | obs_flag=p | obs_flag_label=provisional | conf_status=C | conf_status_label=confidential',
      );
    }
  });

  it('keeps a dimension column on the rows when a later row carries null', () => {
    const rows = [
      row('AT', '2022', 1),
      row('DE', '2022', 2),
      { ...row('FR', '2022', 3), unit: null },
    ];
    const text = renderedText(payload(rows));
    expect(headerColumns(text)).toBe('freq=A | na_item=B1G | time=2022');
    expect(rebuild(text)).toStrictEqual(rows);
  });

  it('keeps a dimension column on the rows when a later row lacks it', () => {
    const { unit: _, ...lacking } = row('FR', '2022', 3);
    const rows = [row('AT', '2022', 1), row('DE', '2022', 2), lacking];
    const text = renderedText(payload(rows));
    expect(headerColumns(text)).toBe('freq=A | na_item=B1G | time=2022');
    expect(rebuild(text)).toStrictEqual(rows);
  });

  it('never states a dimension column that is null on every row', () => {
    const rows = [
      { ...row('AT', '2022', 1), unit: null },
      { ...row('DE', '2022', 2), unit: null },
    ];
    const text = renderedText(payload(rows));
    expect(headerColumns(text)).toBe('freq=A | na_item=B1G | time=2022');
    expect(rebuild(text)).toStrictEqual(rows);
  });

  it('states rows shown on a download the byte budget cut short', () => {
    const text = renderedText({
      ...payload([row('AT', '2022', 1), row('AT', '2023', 2)]),
      budgetExceeded: true,
      rowCount: 900,
    });
    expect(text).toContain(
      '**Same in all 2 rows shown:** freq=A | unit=CP_MEUR | na_item=B1G | geo=AT',
    );
  });
});

describe('eurostatDownloadDataset — period inputs and SDMX faults (real bulk service)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(getEurostatBulkService).mockReturnValue(
      new EurostatBulkService({} as never, {} as never),
    );
    setCanvas(undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const tsvReply = () => new Response(UNE_TSV, { status: 200 });
  const requestedUrl = (call = 0): URL => new URL(String(fetchMock.mock.calls[call]?.[0]));

  for (const [label, sent, expected] of [
    ['an empty string', '', null],
    ['a whitespace-only string', '   ', null],
    ['a padded year', '  2020  ', '2020'],
  ] as const) {
    it(`sends ${label} as ${expected === null ? 'no bound' : `"${expected}"`}`, async () => {
      fetchMock.mockImplementationOnce(async () => tsvReply());
      await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'une_rt_m',
        since_period: sent,
        until_period: sent,
      });
      expect(requestedUrl().searchParams.get('startPeriod')).toBe(expected);
      expect(requestedUrl().searchParams.get('endPeriod')).toBe(expected);
    });
  }

  for (const period of [
    '2020',
    '2020-01',
    '2020-01-15',
    '2020-Q1',
    '2020-q1',
    '2020-s1',
    '2020-W1',
    '2020-w01',
    '2020-W53',
    '2020-M01',
    '2020-M1',
    '2020-m01',
    '2024-02-29',
    '2020-T1',
    '2026-D001',
    '2024-D366',
  ]) {
    it(`passes "${period}" through on either bound`, async () => {
      fetchMock.mockImplementation(async () => tsvReply());
      await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'une_rt_m',
        since_period: period,
      });
      await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'une_rt_m',
        until_period: period,
      });
      expect(requestedUrl(0).searchParams.get('startPeriod')).toBe(period);
      expect(requestedUrl(1).searchParams.get('endPeriod')).toBe(period);
    });
  }

  describe('malformed period bounds (#47)', () => {
    const REJECTED = [
      '2020-13',
      '2020-00',
      '2020-Q5',
      '2020-Q9',
      '2020-S3',
      '2020-W54',
      '2021-W53',
      '2026-02-30',
      '2020-1',
      '2020Q1',
      '202001',
      'banana',
      '2020-Q05',
      '2021-W053',
    ];
    for (const period of REJECTED) {
      for (const bound of ['since_period', 'until_period'] as const) {
        it(`rejects ${bound} "${period}" as invalid_period before any request`, async () => {
          const result = await runToolContract(eurostatDownloadDataset, {
            dataset_code: 'une_rt_m',
            [bound]: period,
          });
          expect(fetchMock).not.toHaveBeenCalled();
          expect(result.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.ValidationError,
              message: expect.stringContaining(`${bound} "${period}"`),
              data: {
                reason: 'invalid_period',
                recovery: { hint: expect.stringMatching(/YYYY-MM-DD.*YYYY-Qn.*YYYY-Wnn/) },
              },
            },
          });
          const text = result.content
            .map((block) => ('text' in block ? block.text : ''))
            .join('\n');
          expect(text).toMatch(/Recovery:.*YYYY-Qn/s);
        });
      }
    }

    for (const [sent, canonical] of [
      ['2020-Q01', '2020-Q1'],
      ['2020-q01', '2020-q1'],
      ['2020-S01', '2020-S1'],
      ['2020-W001', '2020-W01'],
      ['2020-M001', '2020-M01'],
      ['2026-D1', '2026-D001'],
      ['2020-A1', '2020'],
    ] as const) {
      it(`sends the zero-padded "${sent}" as "${canonical}" on either bound and echoes it`, async () => {
        fetchMock.mockImplementation(async () => tsvReply());
        const since = await runToolContract(eurostatDownloadDataset, {
          dataset_code: 'une_rt_m',
          since_period: sent,
        });
        const until = await runToolContract(eurostatDownloadDataset, {
          dataset_code: 'une_rt_m',
          until_period: ` ${sent} `,
        });
        expect(requestedUrl(0).searchParams.get('startPeriod')).toBe(canonical);
        expect(requestedUrl(1).searchParams.get('endPeriod')).toBe(canonical);
        expect(since.structuredContent).toMatchObject({
          appliedQuery: { sincePeriod: canonical },
        });
        expect(until.structuredContent).toMatchObject({
          appliedQuery: { untilPeriod: canonical },
        });
      });
    }

    it('rejects a bad period before the dimension-order lookup a filtered download makes', async () => {
      const getDimensionOrder = vi.fn();
      vi.mocked(getEurostatDataService).mockReturnValue({ getDimensionOrder } as never);
      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'une_rt_m',
        filters: { geo: ['DE'] },
        since_period: '2020-13',
      });
      expect(getDimensionOrder).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_period' } },
      });
    });

    it('rejects an inverted range before any request, naming both bounds (#53)', async () => {
      const getDimensionOrder = vi.fn();
      vi.mocked(getEurostatDataService).mockReturnValue({ getDimensionOrder } as never);
      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'une_rt_m',
        filters: { geo: ['DE'] },
        since_period: '2024-01',
        until_period: '2020-01',
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(getDimensionOrder).not.toHaveBeenCalled();
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          message:
            'since_period "2024-01" starts after until_period "2020-01" ends, so the range holds no period.',
          data: { reason: 'invalid_period' },
        },
      });
    });

    it('sends a cross-frequency range that holds periods (#53)', async () => {
      fetchMock.mockImplementationOnce(async () => tsvReply());
      await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'une_rt_m',
        since_period: '2020-06',
        until_period: '2020',
      });
      expect(requestedUrl().searchParams.get('startPeriod')).toBe('2020-06');
      expect(requestedUrl().searchParams.get('endPeriod')).toBe('2020');
    });

    it('builds the same key for an upper-case filter key as for its lower-case form (#54)', async () => {
      vi.mocked(getEurostatDataService).mockReturnValue({
        getDimensionOrder: vi
          .fn()
          .mockResolvedValue(['freq', 's_adj', 'age', 'unit', 'sex', 'geo']),
        getDatasetStatus: vi.fn().mockResolvedValue({ checked: true }),
        getEarlierGeoRegionVersions: vi
          .fn()
          .mockResolvedValue({ checked: true, versions: new Map() }),
      } as never);
      fetchMock.mockImplementation(async () => tsvReply());
      const upper = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'une_rt_m',
        filters: { GEO: ['DE'], Unit: ['PC_ACT'] },
      });
      await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'une_rt_m',
        filters: { geo: ['DE'], unit: ['PC_ACT'] },
      });
      expect(upper.isError).not.toBe(true);
      expect(requestedUrl(0).pathname).toBe(requestedUrl(1).pathname);
      expect(requestedUrl(0).pathname).toMatch(/\/une_rt_m\/\.\.\.PC_ACT\.\.DE$/);
    });

    it('builds the key for ["", "DE"] as for ["DE"], with no empty position (#61)', async () => {
      vi.mocked(getEurostatDataService).mockReturnValue({
        getDimensionOrder: vi
          .fn()
          .mockResolvedValue(['freq', 's_adj', 'age', 'unit', 'sex', 'geo']),
        getDatasetStatus: vi.fn().mockResolvedValue({ checked: true }),
        getEarlierGeoRegionVersions: vi
          .fn()
          .mockResolvedValue({ checked: true, versions: new Map() }),
      } as never);
      fetchMock.mockImplementation(async () => tsvReply());
      const blank = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'une_rt_m',
        filters: { geo: ['', 'DE', '  '], unit: ['PC_ACT'] },
      });
      await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'une_rt_m',
        filters: { geo: ['DE'], unit: ['PC_ACT'] },
      });
      expect(blank.isError).not.toBe(true);
      expect(requestedUrl(0).pathname).toBe(requestedUrl(1).pathname);
      expect(requestedUrl(0).pathname).toMatch(/\/une_rt_m\/\.\.\.PC_ACT\.\.DE$/);
      expect(blank.structuredContent).toMatchObject({
        appliedQuery: { filters: { geo: ['DE'], unit: ['PC_ACT'] } },
      });
    });

    it('sends a blank-only filter as no key at all, the same request as an empty array (#61)', async () => {
      const getDimensionOrder = vi.fn();
      vi.mocked(getEurostatDataService).mockReturnValue({
        getDimensionOrder,
        getDatasetStatus: vi.fn().mockResolvedValue({ checked: true }),
        getEarlierGeoRegionVersions: vi
          .fn()
          .mockResolvedValue({ checked: true, versions: new Map() }),
      } as never);
      fetchMock.mockImplementation(async () => tsvReply());
      const results = [];
      for (const geo of [[''], ['  '], []]) {
        results.push(
          await runToolContract(eurostatDownloadDataset, {
            dataset_code: 'une_rt_m',
            filters: { geo },
          }),
        );
      }
      expect(requestedUrl(0).toString()).toBe(requestedUrl(2).toString());
      expect(requestedUrl(1).toString()).toBe(requestedUrl(2).toString());
      expect(requestedUrl(0).pathname).toMatch(/\/data\/une_rt_m$/);
      expect(getDimensionOrder).not.toHaveBeenCalled();
      for (const result of results) {
        expect(result.isError).not.toBe(true);
        expect(
          (result.structuredContent as { appliedQuery: { filters: object } }).appliedQuery.filters,
        ).toEqual({});
      }
    });

    it('maps fault 140 TIME_PERIOD_FILTER_SPEC_INVALID to invalid_period, not filter_arity', async () => {
      fetchMock.mockImplementationOnce(
        async () =>
          new Response(
            soapFault(
              '140',
              'TIME_PERIOD_FILTER_SPEC_INVALID: Impossible to apply time dimension filtering',
            ),
            { status: 400 },
          ),
      );
      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'une_rt_m',
        since_period: '2020',
      });
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'invalid_period',
            recovery: { hint: expect.stringContaining('YYYY-Qn') },
          },
        },
      });
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      expect(text).not.toMatch(/filter positions/);
    });

    it('names the period range in the no_results hint for an empty table', async () => {
      fetchMock.mockImplementationOnce(
        async () =>
          new Response('freq,unit,na_item,geo\\TIME_PERIOD\t1975 \t1976 \r\n', { status: 200 }),
      );
      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'nama_10_gdp',
        until_period: '1980',
      });
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          data: {
            reason: 'no_results',
            recovery: {
              hint: expect.stringMatching(/eurostat_get_dimension_values.*until_period "1980"/s),
            },
          },
        },
      });
    });

    it('keeps the no_results hint about filter values when no range was given', async () => {
      fetchMock.mockImplementationOnce(
        async () =>
          new Response('freq,unit,na_item,geo\\TIME_PERIOD\t1975 \t1976 \r\n', { status: 200 }),
      );
      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'nama_10_gdp',
      });
      const hint = (result.structuredContent as { error: { data: { recovery: { hint: string } } } })
        .error.data.recovery.hint;
      expect(hint).toContain('eurostat_get_dimension_values');
      expect(hint).not.toMatch(/since_period "|until_period "/);
    });
  });

  it('runs a filtered download when the unfiltered latest-period slice exceeds the extraction limit (#57)', async () => {
    vi.mocked(getEurostatDataService).mockReturnValue(
      new EurostatDataService({} as never, {} as never),
    );
    const EARN_TSV =
      'freq,nace_r2,isco08,worktime,age,sex,indic_se,geo\\TIME_PERIOD\t2018 \t2022 \r\n' +
      'A,B-S_X_O,TOTAL,FT,TOTAL,T,MEAN_E_EUR,DE\t48000 \t53000 \r\n';
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/statistics/1.0/data/')) {
        return new Response(
          '{ "error": [{"status": 413,"id": 413,"label": "EXTRACTION_TOO_BIG: The requested extraction is too big"}]}',
          { status: 413 },
        );
      }
      if (url.pathname.includes('/sdmx/2.1/datastructure/')) {
        return new Response(sdmxDataStructureXml(), { status: 200 });
      }
      if (url.pathname.includes('/sdmx/2.1/data/')) return new Response(EARN_TSV, { status: 200 });
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'earn_ses_annual',
      filters: { geo: ['DE'] },
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      rowCount: 2,
      dimensionsUsed: EARN_SES_ANNUAL_DIMENSIONS,
    });
    const dataUrl = fetchMock.mock.calls
      .map(([input]) => new URL(String(input)))
      .find(({ pathname }) => pathname.includes('/sdmx/2.1/data/'));
    // Eight positions, the filter on the last: the key the structure definition orders.
    expect(dataUrl?.pathname).toMatch(/\/earn_ses_annual\/\.\.\.\.\.\.\.DE$/);
  });

  it('fails a filtered download whose structure read meets a 503 outage as a retryable upstream_fault', async () => {
    vi.mocked(getEurostatDataService).mockReturnValue(
      new EurostatDataService({} as never, {} as never),
    );
    fetchMock.mockImplementation(
      async () => new Response('Service Unavailable', { status: 503, statusText: 'Unavailable' }),
    );
    vi.useFakeTimers();
    try {
      const pending = runToolContract(eurostatDownloadDataset, {
        dataset_code: 'DS-045409',
        filters: { freq: ['A'] },
      });
      // Past the structure read's 1 s / 2 s / 4 s backoff, jitter included.
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await pending;

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'upstream_fault', retryable: true },
        },
      });
      const hint = (result.structuredContent as { error: { data: { recovery: { hint: string } } } })
        .error.data.recovery.hint;
      expect(hint).toContain('DS-045409');
      expect(hint).toMatch(/retry in a few minutes/i);
      expect(hint).not.toContain('TSV');
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      expect(text).toContain(`Recovery: ${hint}`);
      expect(text).toContain('reason upstream_fault · retryable');
      // The structure read retried to exhaustion; no bulk request followed it.
      const paths = fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname);
      expect(paths).toHaveLength(4);
      expect(paths.every((p) => p.includes('/sdmx/2.1/datastructure/'))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('an unavailable SDMX data endpoint on an unfiltered download (#71)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Run the call past the 1 s / 2 s / 4 s backoff (plus jitter) without waiting it out. */
    const callSettled = async (context?: { signal: AbortSignal }) => {
      const pending = runToolContract(
        eurostatDownloadDataset,
        { dataset_code: 'nama_10_gdp' },
        context && { context },
      );
      await vi.advanceTimersByTimeAsync(60_000);
      return pending;
    };
    const errorOf = (result: { structuredContent?: unknown }) =>
      (result.structuredContent as { error: { code: number; data: Record<string, unknown> } })
        .error;
    const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
      result.content.map((block) => block.text ?? '').join('\n');

    it.each([
      ['a plain-text 503', 'Service Unavailable'],
      ['an HTML 503 page', '<!DOCTYPE html><html><body><h1>503</h1></body></html>'],
    ])(
      'retries %s, then fails as a retryable upstream_fault on both surfaces',
      async (_label, body) => {
        fetchMock.mockImplementation(
          async () => new Response(body, { status: 503, statusText: 'Unavailable' }),
        );
        const result = await callSettled();
        expect(result.isError).toBe(true);
        const error = errorOf(result);
        expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(error.data).toMatchObject({
          reason: 'upstream_fault',
          retryable: true,
          recovery: { hint: expect.stringContaining('"nama_10_gdp"') },
        });
        const hint = (error.data.recovery as { hint: string }).hint;
        expect(hint).toContain('HTTP 503');
        expect(hint).toMatch(/retry in a few minutes/i);
        expect(hint).not.toContain('TSV');
        expect(hint).not.toContain('dimension order');
        const text = textOf(result);
        expect(text).toContain(`Recovery: ${hint}`);
        expect(text).toContain('reason upstream_fault · retryable');
        const paths = fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname);
        expect(paths).toHaveLength(4);
        expect(paths.every((p) => p.includes('/sdmx/2.1/data/'))).toBe(true);
      },
    );

    it('fails an unreachable host the same way', async () => {
      fetchMock.mockImplementation(async () => {
        throw new TypeError('fetch failed');
      });
      const result = await callSettled();
      const error = errorOf(result);
      expect(error.data).toMatchObject({ reason: 'upstream_fault', retryable: true });
      expect((error.data.recovery as { hint: string }).hint).toContain('could not be reached');
      expect(textOf(result)).toContain('reason upstream_fault · retryable');
    });

    it('downloads once the endpoint recovers inside the retry budget', async () => {
      fetchMock
        .mockImplementationOnce(async () => new Response('Service Unavailable', { status: 503 }))
        .mockImplementation(async () => new Response(UNE_TSV, { status: 200 }));
      const result = await callSettled();
      expect(result.isError).not.toBe(true);
      expect((result.structuredContent as { rowCount: number }).rowCount).toBeGreaterThan(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('keeps the non-TSV hint, with no retryable flag, for an unmodeled fault on a 4xx', async () => {
      fetchMock.mockImplementation(
        async () => new Response(soapFault('999', 'SOMETHING_ELSE: unmodelled'), { status: 400 }),
      );
      const result = await callSettled();
      const error = errorOf(result);
      expect(error.data).toMatchObject({ reason: 'upstream_fault' });
      expect(error.data.retryable).toBeUndefined();
      expect((error.data.recovery as { hint: string }).hint).toContain(
        'did not return a TSV table',
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('leaves a cancelled download as a cancellation, not an outage', async () => {
      const controller = new AbortController();
      fetchMock.mockImplementation(async () => {
        controller.abort();
        return new Response('Service Unavailable', { status: 503 });
      });
      const error = errorOf(await callSettled({ signal: controller.signal }));
      expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(error.data?.reason).not.toBe('upstream_fault');
    });
  });

  /**
   * A non-retried HTTP status, an unreadable structure and a body that is not a TSV
   * table are three different failures under one reason; the hint says which.
   */
  describe('upstream_fault hints name what failed (#94)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Run the call past any retry backoff without waiting it out. */
    const settled = async (input: { dataset_code: string; filters?: Record<string, string[]> }) => {
      const pending = runToolContract(eurostatDownloadDataset, input);
      await vi.advanceTimersByTimeAsync(60_000);
      return pending;
    };
    const failureOf = (result: { structuredContent?: unknown }) =>
      (
        result.structuredContent as {
          error: {
            code: number;
            data: Record<string, unknown> & { recovery: { hint: string } };
            message: string;
          };
        }
      ).error;
    const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
      result.content.map((block) => block.text ?? '').join('\n');
    const paths = () => fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname);
    /** A filtered download reads the structure before the data. */
    const filtered = () => {
      vi.mocked(getEurostatDataService).mockReturnValue(
        new EurostatDataService({} as never, {} as never),
      );
      return { dataset_code: 'DS-045409', filters: { freq: ['A'] } };
    };
    const answerStructure = (body: string, status = 200) =>
      fetchMock.mockImplementation(async (input: unknown) => {
        if (new URL(String(input)).pathname.includes('/sdmx/2.1/datastructure/')) {
          return new Response(body, { status });
        }
        throw new Error(`Unexpected request: ${String(input)}`);
      });

    describe('what stays as it was (characterization)', () => {
      it('keeps the TSV hint, word for word, for a data body that is not a TSV table', async () => {
        fetchMock.mockImplementation(
          async () => new Response(soapFault('999', 'SOMETHING_ELSE: unmodelled'), { status: 200 }),
        );
        const result = await settled({ dataset_code: 'nama_10_gdp' });
        const error = failureOf(result);
        expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(error.data.reason).toBe('upstream_fault');
        expect(error.data.retryable).toBeUndefined();
        expect(error.data.recovery.hint).toBe(
          'The SDMX endpoint did not return a TSV table for "nama_10_gdp". Retry in a few minutes, or narrow the request with dimension filters.',
        );
        expect(textOf(result)).toContain(`Recovery: ${error.data.recovery.hint}`);
      });

      it('keeps the data-endpoint outage hint, word for word, for a 503 on every attempt', async () => {
        fetchMock.mockImplementation(
          async () => new Response('Service Unavailable', { status: 503 }),
        );
        const error = failureOf(await settled({ dataset_code: 'nama_10_gdp' }));
        expect(error.data).toMatchObject({ reason: 'upstream_fault', retryable: true });
        expect(error.data.recovery.hint).toBe(
          `Eurostat's SDMX data endpoint answered HTTP 503 for "nama_10_gdp" on every attempt — an upstream outage, not a fault in the request. Retry in a few minutes.`,
        );
      });

      it('keeps the structure-endpoint outage hint, word for word, for a 503 on every attempt', async () => {
        const input = filtered();
        answerStructure('Service Unavailable', 503);
        const error = failureOf(await settled(input));
        expect(error.data).toMatchObject({ reason: 'upstream_fault', retryable: true });
        expect(error.data.recovery.hint).toBe(
          `Eurostat's SDMX structure endpoint answered HTTP 503 for "DS-045409" on every attempt, so the dimension order a filtered download needs could not be read — an upstream outage, not a fault in the request. Retry in a few minutes.`,
        );
      });
    });

    it('names a 501 from the data endpoint, which is not retried', async () => {
      expect(
        eurostatDownloadDataset.errors?.find(({ reason }) => reason === 'upstream_fault')?.recovery,
      ).toBe('Retry in a few minutes, or narrow the request with dimension filters.');
      fetchMock.mockImplementation(async () => new Response('Not Implemented', { status: 501 }));
      const result = await settled({ dataset_code: 'nama_10_gdp' });
      const error = failureOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data.reason).toBe('upstream_fault');
      expect(error.data.retryable).toBeUndefined();
      expect(error.message).toContain('answered HTTP 501');
      expect(error.data.recovery.hint).toBe(
        `Eurostat's SDMX data endpoint answered HTTP 501 for "nama_10_gdp", a status this server does not retry on its own. Retry in a few minutes. If it fails the same way, eurostat_query_dataset reads the observations through the Statistics API, a separate endpoint, for a slice small enough to return.`,
      );
      expect(textOf(result)).toContain(`Recovery: ${error.data.recovery.hint}`);
      expect(paths()).toHaveLength(1);
      expect(paths()[0]).toContain('/sdmx/2.1/data/');
    });

    it.each([
      [403, false, 1, 'Use eurostat_query_dataset'],
      [429, true, 4, 'Retry in a few minutes, or use eurostat_query_dataset'],
    ] as const)(
      'offers recovery after HTTP %i from the data endpoint',
      async (status, retryable, attempts, start) => {
        fetchMock.mockImplementation(async () => new Response(null, { status }));
        const result = await settled({ dataset_code: 'nama_10_gdp' });
        const error = failureOf(result);
        expect(error.data).toMatchObject({
          reason: 'upstream_fault',
          status,
          retryable,
        });
        expect(error.data.recovery.hint.startsWith(start)).toBe(true);
        expect(textOf(result)).toContain(`Recovery: ${error.data.recovery.hint}`);
        expect(paths()).toHaveLength(attempts);
      },
    );

    it('keeps structure HTTP 414 distinct from a refused data URL', async () => {
      const input = filtered();
      answerStructure('URI Too Long', 414);
      const result = await settled(input);
      expect(failureOf(result).data.recovery.hint).toMatch(/^Use eurostat_query_dataset/);
      expect(paths()).toHaveLength(1);
    });

    it('splits long geographic lists on HTTP 414 only for the data URL', async () => {
      filtered();
      fetchMock.mockImplementation(async (input: unknown) =>
        String(input).includes('/datastructure/')
          ? new Response(
              readFileSync(new URL('../fixtures/nama-10-gdp-datastructure.xml', import.meta.url)),
            )
          : new Response('URI Too Long', { status: 414 }),
      );
      const result = await settled({
        dataset_code: 'nama_10_gdp',
        filters: { GEO: ['DE,FR'], geo: ['NL+BE'], unit: ['CP_MEUR'] },
      });
      const { data } = failureOf(result);
      expect(data).toMatchObject({ reason: 'upstream_fault', status: 414, retryable: false });
      expect(data.recovery.hint).toContain('geo (4 values)');
      expect(data.recovery.hint).toContain('entire level');
      expect(data.recovery.hint).toContain('geo_level');
      expect(textOf(result)).toContain(`Recovery: ${data.recovery.hint}`);
      expect(paths()).toHaveLength(2);
    });

    it('offers the Statistics API after a deterministic filtered structure refusal', async () => {
      const input = filtered();
      answerStructure('Forbidden', 403);
      const result = await settled(input);
      const error = failureOf(result);
      expect(error.data).toMatchObject({ reason: 'upstream_fault', status: 403, retryable: false });
      expect(error.data.recovery.hint).toMatch(/^Use eurostat_query_dataset/);
      expect(textOf(result)).toContain(`Recovery: ${error.data.recovery.hint}`);
      expect(paths()).toHaveLength(1);
      expect(paths()[0]).toContain('/sdmx/2.1/datastructure/');
    });

    it('names a 501 from the structure endpoint of a filtered download', async () => {
      const input = filtered();
      answerStructure('Not Implemented', 501);
      const result = await settled(input);
      const error = failureOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data.reason).toBe('upstream_fault');
      expect(error.data.retryable).toBeUndefined();
      // A DS-* collection refuses an unfiltered download as too large, so none is offered.
      expect(error.data.recovery.hint).toBe(
        `Eurostat's SDMX structure endpoint answered HTTP 501 for "DS-045409", a status this server does not retry on its own, so the dimension order a filtered download needs could not be read. Retry in a few minutes. If it fails the same way, eurostat_query_dataset takes the same filters through the Statistics API, which does not depend on this structure.`,
      );
      expect(textOf(result)).toContain(`Recovery: ${error.data.recovery.hint}`);
      // One structure read, not retried, and no data request after it.
      expect(paths()).toHaveLength(1);
      expect(paths()[0]).toContain('/sdmx/2.1/datastructure/');
    });

    /** A filtered main-host download, which an unfiltered one can stand in for. */
    const filteredMainHost = () => {
      vi.mocked(getEurostatDataService).mockReturnValue(
        new EurostatDataService({} as never, {} as never),
      );
      return { dataset_code: 'nama_10_gdp', filters: { freq: ['A'] } };
    };

    it('offers a main-host dataset the unfiltered download beside a structure-endpoint 501', async () => {
      const input = filteredMainHost();
      answerStructure('Not Implemented', 501);
      const error = failureOf(await settled(input));
      expect(error.data.reason).toBe('upstream_fault');
      expect(error.data.recovery.hint).toBe(
        `Eurostat's SDMX structure endpoint answered HTTP 501 for "nama_10_gdp", a status this server does not retry on its own, so the dimension order a filtered download needs could not be read. Retry in a few minutes. If it fails the same way, eurostat_query_dataset takes the same filters through the Statistics API, which does not depend on this structure, and a download without filters skips the read.`,
      );
    });

    const STRUCTURE_BODY_HINT = `Eurostat returned a structure definition for "DS-045409" that this server cannot build a positional filter key from, so the filtered download was not sent. Retry in a few minutes. If it fails the same way, eurostat_query_dataset takes the same filters through the Statistics API, which does not depend on this structure.`;
    const MAIN_HOST_STRUCTURE_BODY_HINT = `Eurostat returned a structure definition for "nama_10_gdp" that this server cannot build a positional filter key from, so the filtered download was not sent. Retry in a few minutes. If it fails the same way, eurostat_query_dataset takes the same filters through the Statistics API, which does not depend on this structure, and a download without filters skips the read.`;

    it('gives a structure body that failed to parse the structure wording', async () => {
      const input = filtered();
      answerStructure(sdmxDataStructureXml().slice(0, 600));
      const result = await settled(input);
      const error = failureOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data.reason).toBe('upstream_fault');
      expect(error.data.retryable).toBeUndefined();
      expect(error.message).toContain('malformed SDMX metadata');
      expect(error.data.recovery.hint).toBe(STRUCTURE_BODY_HINT);
      expect(textOf(result)).toContain(`Recovery: ${STRUCTURE_BODY_HINT}`);
      expect(paths()).toHaveLength(1);
    });

    it('gives a structure that names no dimensions the structure wording', async () => {
      const input = filtered();
      answerStructure(sdmxDataStructureXml([]));
      const result = await settled(input);
      const error = failureOf(result);
      expect(error.data.reason).toBe('upstream_fault');
      expect(error.data.retryable).toBeUndefined();
      expect(error.message).toBe(
        'Eurostat reported no dimensions for dataset "DS-045409", so a positional filter key cannot be built. Re-read the dimensions with eurostat_get_dataset_info.',
      );
      expect(error.data.recovery.hint).toBe(STRUCTURE_BODY_HINT);
      expect(textOf(result)).not.toContain('without filters');
      expect(paths()).toHaveLength(1);
    });

    it('keeps the unfiltered offer for a main-host structure that is malformed or names no dimensions', async () => {
      const input = filteredMainHost();
      answerStructure(sdmxDataStructureXml().slice(0, 600));
      expect(failureOf(await settled(input)).data.recovery.hint).toBe(
        MAIN_HOST_STRUCTURE_BODY_HINT,
      );

      answerStructure(sdmxDataStructureXml([]));
      const error = failureOf(await settled(input));
      expect(error.message).toBe(
        'Eurostat reported no dimensions for dataset "nama_10_gdp", so a positional filter key cannot be built. Retry without filters to download the whole dataset.',
      );
      expect(error.data.recovery.hint).toBe(MAIN_HOST_STRUCTURE_BODY_HINT);
    });

    it('leaves the retry verdict to retryable in the upstream_fault contract, naming no HTTP status', () => {
      const when = eurostatDownloadDataset.errors?.find(
        ({ reason }) => reason === 'upstream_fault',
      )?.when;
      expect(when).toContain('failed or was unreachable on every attempt');
      expect(when).toContain('retryable says whether a later call can succeed');
      expect(when).not.toMatch(/HTTP \d/);
    });
  });

  it('maps fault 140 INVALID_QUERY_NB_FILTERS to filter_arity', async () => {
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(soapFault('140', 'INVALID_QUERY_NB_FILTERS: Incorrect number of filters'), {
          status: 400,
        }),
    );
    const result = await runToolContract(eurostatDownloadDataset, { dataset_code: 'une_rt_m' });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'filter_arity',
          recovery: {
            hint: 'Eurostat expected a different number of filter positions for "une_rt_m" than its metadata reports. Re-read the dimensions with eurostat_get_dataset_info, or retry without filters.',
          },
        },
      },
    });
  });

  it('offers no unfiltered retry for fault 140 on a DS-* collection, which Eurostat serves only filtered', async () => {
    vi.mocked(getEurostatDataService).mockReturnValue(
      new EurostatDataService({} as never, {} as never),
    );
    const dsd = readFileSync(
      new URL('../fixtures/comext/ds-045409-datastructure.xml', import.meta.url),
      'utf8',
    );
    fetchMock.mockImplementation(async (input: unknown) =>
      new URL(String(input)).pathname.includes('/sdmx/2.1/datastructure/')
        ? new Response(dsd, { status: 200 })
        : new Response(soapFault('140', 'INVALID_QUERY_NB_FILTERS: Incorrect number of filters'), {
            status: 400,
          }),
    );
    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'DS-045409',
      filters: { freq: ['A'] },
    });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'filter_arity',
          recovery: {
            hint: 'Eurostat expected a different number of filter positions for "DS-045409" than its metadata reports. Re-read the dimensions with eurostat_get_dataset_info.',
          },
        },
      },
    });
    const recovery = eurostatDownloadDataset.errors?.find(
      ({ reason }) => reason === 'filter_arity',
    )?.recovery;
    expect(recovery).toMatch(/^Re-read the dimensions with eurostat_get_dataset_info/);
    expect(recovery).toContain(
      'except a DS-* Comext collection, which Eurostat serves only filtered',
    );
  });

  /**
   * The data service caches the dimension order for an hour, so a structure change inside
   * that hour would fail every filtered download with filter_arity until the entry expired.
   * The refusal drops the cached order instead, and the next download reads it again (#105).
   */
  describe('a stale cached dimension order (#105)', () => {
    let data: EurostatDataService;
    const ARITY_FAULT = () =>
      new Response(soapFault('140', 'INVALID_QUERY_NB_FILTERS: Incorrect number of filters'), {
        status: 400,
      });
    const namaStructure = () =>
      new Response(
        sdmxDataStructureXml(DIMENSIONS.map((id, index) => ({ id, position: index + 1 }))),
        { status: 200 },
      );
    const isStructureRead = (input: unknown) =>
      new URL(String(input)).pathname.includes('/sdmx/2.1/datastructure/');
    const isDataflowRead = (input: unknown) =>
      new URL(String(input)).pathname.includes('/sdmx/2.1/dataflow/');
    const isCodelistRead = (input: unknown) =>
      new URL(String(input)).pathname.includes('/sdmx/2.1/codelist/');
    const isSecondaryRead = (input: unknown) => isDataflowRead(input) || isCodelistRead(input);
    const kinds = () =>
      fetchMock.mock.calls
        .filter(([input]) => !isSecondaryRead(input))
        .map(([input]) => (isStructureRead(input) ? 'structure' : 'data'));
    const filtered = {
      dataset_code: 'nama_10_gdp',
      filters: { unit: ['CP_MEUR'], na_item: ['B1GQ'], geo: ['DE', 'FR'] },
      since_period: '2024',
    };

    beforeEach(() => {
      data = new EurostatDataService({} as never, {} as never);
      vi.mocked(getEurostatDataService).mockReturnValue(data);
    });

    it('reads the order once for two filtered downloads within the hour (characterization)', async () => {
      fetchMock.mockImplementation(async (input: unknown) =>
        isStructureRead(input) ? namaStructure() : new Response(NAMA_DE_FR_TSV, { status: 200 }),
      );
      for (let call = 0; call < 2; call++) {
        const result = await runToolContract(eurostatDownloadDataset, filtered);
        expect(result.isError).not.toBe(true);
      }
      expect(kinds()).toEqual(['structure', 'data', 'data']);
    });

    it('drops the order on filter_arity, so the repeat reads the structure again', async () => {
      const forget = vi.spyOn(data, 'forgetDimensionOrder');
      let dataReads = 0;
      fetchMock.mockImplementation(async (input: unknown) => {
        if (isStructureRead(input)) return namaStructure();
        dataReads++;
        return dataReads === 1 ? ARITY_FAULT() : new Response(NAMA_DE_FR_TSV, { status: 200 });
      });

      const refused = await runToolContract(eurostatDownloadDataset, filtered);
      expect(refused.structuredContent).toMatchObject({
        error: { data: { reason: 'filter_arity' } },
      });
      expect(forget).toHaveBeenCalledExactlyOnceWith('nama_10_gdp');

      const repeat = await runToolContract(eurostatDownloadDataset, filtered);
      expect(repeat.isError).not.toBe(true);
      expect(repeat.structuredContent).toMatchObject({ rowCount: 4 });
      expect(kinds()).toEqual(['structure', 'data', 'structure', 'data']);
    });

    it('leaves the cache alone on filter_arity for an unfiltered download, which read no order', async () => {
      const forget = vi.spyOn(data, 'forgetDimensionOrder');
      fetchMock.mockImplementation(async () => ARITY_FAULT());
      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'nama_10_gdp',
      });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'filter_arity' } },
      });
      expect(forget).not.toHaveBeenCalled();
      expect(kinds()).toEqual(['data']);
    });

    it('drops the order when a filter names a dimension it lacks, so the repeat reads the structure again', async () => {
      // The structure gained `extra` after the first read; a filter on it meets the cached order.
      const GROWN = ['freq', 'unit', 'na_item', 'extra', 'geo'];
      const GROWN_TSV =
        'freq,unit,na_item,extra,geo\\TIME_PERIOD\t2024 \t2025 \n' +
        'A,CP_MEUR,B1GQ,X,DE\t4386940.0 \t4529710.0 \n';
      const forget = vi.spyOn(data, 'forgetDimensionOrder');
      let structureReads = 0;
      fetchMock.mockImplementation(async (input: unknown) => {
        if (!isStructureRead(input)) {
          return new Response(structureReads === 1 ? NAMA_DE_FR_TSV : GROWN_TSV, { status: 200 });
        }
        structureReads++;
        const order = structureReads === 1 ? DIMENSIONS : GROWN;
        return new Response(
          sdmxDataStructureXml(order.map((id, index) => ({ id, position: index + 1 }))),
          { status: 200 },
        );
      });

      const first = await runToolContract(eurostatDownloadDataset, filtered);
      expect(first.isError).not.toBe(true);
      const grown = { ...filtered, filters: { ...filtered.filters, extra: ['X'] } };
      const refused = await runToolContract(eurostatDownloadDataset, grown);
      expect(refused.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_dimension', unknownDimensions: ['extra'] } },
      });
      expect(forget).toHaveBeenCalledExactlyOnceWith('nama_10_gdp');

      const repeat = await runToolContract(eurostatDownloadDataset, grown);
      expect(repeat.isError).not.toBe(true);
      expect(repeat.structuredContent).toMatchObject({ dimensionsUsed: GROWN, rowCount: 2 });
      expect(kinds()).toEqual(['structure', 'data', 'structure', 'data']);
    });

    it('drops the order when Eurostat rejects a filter value, which a reordered structure also causes', async () => {
      const forget = vi.spyOn(data, 'forgetDimensionOrder');
      let dataReads = 0;
      fetchMock.mockImplementation(async (input: unknown) => {
        if (isStructureRead(input)) return namaStructure();
        if (isSecondaryRead(input)) return new Response('', { status: 404 });
        dataReads++;
        return dataReads === 2
          ? new Response(soapFault('150', 'No results found.'), { status: 400 })
          : new Response(NAMA_DE_FR_TSV, { status: 200 });
      });

      await runToolContract(eurostatDownloadDataset, filtered);
      const refused = await runToolContract(eurostatDownloadDataset, filtered);
      expect(refused.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_dimension' } },
      });
      expect(forget).toHaveBeenCalledExactlyOnceWith('nama_10_gdp');
      await runToolContract(eurostatDownloadDataset, filtered);
      expect(kinds()).toEqual(['structure', 'data', 'data', 'structure', 'data']);
    });

    it('keeps the order when Eurostat rejects only the period range', async () => {
      const forget = vi.spyOn(data, 'forgetDimensionOrder');
      let dataReads = 0;
      fetchMock.mockImplementation(async (input: unknown) => {
        if (isStructureRead(input)) return namaStructure();
        if (isSecondaryRead(input)) return new Response('', { status: 404 });
        dataReads++;
        return dataReads === 2
          ? new Response(soapFault('150', "No results found. allowed: TIME_PERIOD: >= '1975'"), {
              status: 400,
            })
          : new Response(NAMA_DE_FR_TSV, { status: 200 });
      });

      await runToolContract(eurostatDownloadDataset, filtered);
      const refused = await runToolContract(eurostatDownloadDataset, filtered);
      expect(refused.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_dimension' } },
      });
      expect(forget).not.toHaveBeenCalled();
    });
  });

  describe('the structure read behind an extraction_too_big (#85)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      // Far past the deadline on both, so neither default stall timeout can end a read for it.
      vi.spyOn(serverConfig, 'getServerConfig').mockReturnValue({
        ...serverConfig.getServerConfig(),
        requestTimeoutMs: 600_000,
        metadataTimeoutMs: 600_000,
      });
      vi.mocked(getEurostatDataService).mockReturnValue(
        new EurostatDataService({} as never, {} as never),
      );
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('gives up on a read that never answers at 5 s, keeping the refusal', async () => {
      const refusal = readFileSync(
        new URL('../fixtures/comext/ds-045409-fault-413.xml', import.meta.url),
        'utf8',
      );
      fetchMock.mockImplementation(async (input: unknown, init?: RequestInit) =>
        new URL(String(input)).pathname.includes('/sdmx/2.1/datastructure/')
          ? new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
                once: true,
              });
            })
          : new Response(refusal, { status: 413 }),
      );
      let settled = false;
      const pending = runToolContract(eurostatDownloadDataset, {
        dataset_code: 'earn_ses_annual',
      }).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);

      const result = await pending;
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'extraction_too_big',
            recovery: {
              hint: expect.stringContaining(
                'Add dimension filters — eurostat_get_dataset_info lists the dimensions of "earn_ses_annual"',
              ),
            },
          },
        },
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });
});

// ---------------------------------------------------------------------------
// Filter values and keys the positional key cannot carry (#100, #104). The real data and
// bulk services run over a stubbed fetch, so the structure read, the key builder, and the
// contract mapping all run.
// ---------------------------------------------------------------------------

/** `ilc_li02`'s structure definition as Eurostat serves it. */
const ILC_LI02_DSD = readFileSync(
  new URL('../fixtures/ilc-li02-datastructure.xml', import.meta.url),
  'utf8',
);

/** `nama_10_gdp` CP_MEUR/B1GQ for DE and FR since 2024, the values Eurostat serves. */
const NAMA_DE_FR_TSV =
  'freq,unit,na_item,geo\\TIME_PERIOD\t2024 \t2025 \n' +
  'A,CP_MEUR,B1GQ,DE\t4386940.0 \t4529710.0 \n' +
  'A,CP_MEUR,B1GQ,FR\t2935236.2 \t2991055.9 \n';

describe('eurostatDownloadDataset — filters the positional key cannot carry (#100, #104)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(getEurostatBulkService).mockReturnValue(
      new EurostatBulkService({} as never, {} as never),
    );
    vi.mocked(getEurostatDataService).mockReturnValue(
      new EurostatDataService({} as never, {} as never),
    );
    setCanvas(undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  type Result = Awaited<ReturnType<typeof runToolContract>>;
  const failureOf = (result: Result) =>
    (
      result.structuredContent as {
        error: {
          code: number;
          data: Record<string, unknown> & { recovery: { hint: string } };
          message: string;
        };
      }
    ).error;
  const textOf = (result: Result) =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
  const paths = () =>
    fetchMock.mock.calls.map(([input]) => decodeURIComponent(new URL(String(input)).pathname));
  /** Answer the structure read with `structure` and the data read with `body`. */
  const serve = (structure: string, body: string) =>
    fetchMock.mockImplementation(async (input: unknown) =>
      new URL(String(input)).pathname.includes('/sdmx/2.1/datastructure/')
        ? new Response(structure, { status: 200 })
        : new Response(body, { status: 200 }),
    );
  const namaStructure = () =>
    sdmxDataStructureXml(DIMENSIONS.map((id, index) => ({ id, position: index + 1 })));

  describe('a value holding "." (#100)', () => {
    it('fails a main-host value before any request, pointing at the value search', async () => {
      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'prc_hicp_manr',
        filters: { geo: ['DE'], coicop: ['01.1.1'] },
        since_period: '2024',
      });
      expect(fetchMock).not.toHaveBeenCalled();
      const error = failureOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('invalid_dimension');
      expect(error.message).toBe(
        'A filter value contains ".", so nothing was sent to Eurostat: "01.1.1" in filters.coicop.',
      );
      expect(error.data.recovery.hint).toContain(
        'eurostat_get_dimension_values, dimension "coicop" and filter "0111"',
      );
      // COICOP 01.1.1 is CP0111: the stripped form is a search word, not a code to write.
      expect(error.data.recovery.hint).not.toContain('Write "0111"');
      const text = textOf(result);
      expect(text).toContain('Recovery: No Eurostat code contains');
      // The quoted values render as code spans, so they read back without escapes.
      expect(text).toContain('filter "`0111`"');
      expect(text).toContain('(reason invalid_dimension');
    });

    it('names every dotted value in one error, each with its own advice', async () => {
      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'prc_hicp_manr',
        filters: { coicop: ['CP0111', '01.1.2'], geo: ['..'] },
      });
      expect(fetchMock).not.toHaveBeenCalled();
      const error = failureOf(result);
      expect(error.data.reason).toBe('invalid_dimension');
      expect(error.message).toBe(
        '2 filter values contain ".", so nothing was sent to Eurostat: "01.1.2" in filters.coicop, ".." in filters.geo.',
      );
      expect(error.data.recovery.hint).toContain('dimension "coicop" and filter "0112"');
      expect(error.data.recovery.hint).toContain(
        'List the codes of "geo" with eurostat_get_dimension_values.',
      );
    });

    it('checks the period bounds first, as before', async () => {
      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'prc_hicp_manr',
        filters: { coicop: ['01.1.1'] },
        since_period: '2020-13',
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(failureOf(result).data.reason).toBe('invalid_period');
    });
  });

  describe('a value holding "+" (#100)', () => {
    it('sends "DE+FR" as an OR of two codes and echoes each code', async () => {
      serve(namaStructure(), NAMA_DE_FR_TSV);
      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'nama_10_gdp',
        filters: { unit: ['CP_MEUR'], na_item: ['B1GQ'], geo: ['DE+FR'] },
        since_period: '2024',
      });
      expect(result.isError).not.toBe(true);
      expect(paths().find((p) => p.includes('/sdmx/2.1/data/'))).toMatch(
        /\/nama_10_gdp\/\.CP_MEUR\.B1GQ\.DE\+FR$/,
      );
      expect(result.structuredContent).toMatchObject({
        rowCount: 4,
        appliedQuery: { filters: { unit: ['CP_MEUR'], na_item: ['B1GQ'], geo: ['DE', 'FR'] } },
      });
      expect(textOf(result)).toContain('geo=[DE, FR]');
    });

    it('sends "DE+" as DE alone, dropping the blank piece', async () => {
      serve(namaStructure(), NAMA_DE_FR_TSV.split('\n').slice(0, 2).join('\n'));
      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'nama_10_gdp',
        filters: { unit: ['CP_MEUR'], na_item: ['B1GQ'], geo: ['DE+'] },
        since_period: '2024',
      });
      expect(result.isError).not.toBe(true);
      expect(paths().find((p) => p.includes('/sdmx/2.1/data/'))).toMatch(
        /\/nama_10_gdp\/\.CP_MEUR\.B1GQ\.DE$/,
      );
      expect(result.structuredContent).toMatchObject({
        rowCount: 2,
        appliedQuery: { filters: { geo: ['DE'] } },
      });
    });
  });

  describe('a filter key that is not a dimension (#104)', () => {
    it('names every unknown key and the key order on both surfaces, sending no data request', async () => {
      serve(ILC_LI02_DSD, 'no data request expected');
      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'ilc_li02',
        filters: { geo: ['FR'], indic_il: ['LI_R_MD60'], incgrp: ['TOTAL'] },
      });
      const error = failureOf(result);
      const order = ['freq', 'statinfo', 'unit', 'rskpovth', 'sex', 'age', 'geo'];
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      // No time key among them, so the message says nothing about the period inputs (#109).
      expect(error.message).toBe(
        'Filter names "indic_il", "incgrp", which are not dimensions of this dataset. Filterable dimensions, in key order: freq, statinfo, unit, rskpovth, sex, age, geo.',
      );
      expect(error.data).toMatchObject({
        reason: 'invalid_dimension',
        unknownDimensions: ['indic_il', 'incgrp'],
        dimensionOrder: order,
        recovery: {
          hint: 'Rename each filter key the error names to one of the dimensions it lists.',
        },
      });
      const text = textOf(result);
      expect(text).toContain(`Filterable dimensions, in key order: ${order.join(', ')}.`);
      expect(text).toContain(
        'Recovery: Rename each filter key the error names to one of the dimensions it lists.',
      );
      // The rename hint carries no period advice: a key is not a period.
      expect(text).not.toContain("inside the dataset's coverage");
      expect(paths()).toEqual([expect.stringContaining('/sdmx/2.1/datastructure/ESTAT/ilc_li02')]);
    });
  });

  describe('a time filter key (#109)', () => {
    const TIME_SENTENCE = 'The time dimension is filtered with since_period/until_period instead.';
    const BY_RANGE = 'the bulk download selects periods by range, not by filter.';
    const refused = async (input: Record<string, unknown>) => {
      serve(namaStructure(), 'no data request expected');
      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'nama_10_gdp',
        ...input,
      });
      // Refused by the key builder: the structure read is the only request.
      expect(paths()).toEqual([
        expect.stringContaining('/sdmx/2.1/datastructure/ESTAT/nama_10_gdp'),
      ]);
      const error = failureOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('invalid_dimension');
      expect(error.data.dimensionOrder).toEqual(DIMENSIONS);
      return { error, text: textOf(result) };
    };

    for (const key of ['time', 'time_period', 'TIME', 'Time_Period', 'TIME_PERIOD']) {
      it(`tells "${key}" to move to since_period/until_period, not to be renamed`, async () => {
        const { error, text } = await refused({ filters: { [key]: ['2024'], geo: ['DE'] } });
        expect(error.message).toBe(
          `Filter names "${key}", which is not a dimension of this dataset. Filterable dimensions, in key order: freq, unit, na_item, geo. ${TIME_SENTENCE}`,
        );
        expect(error.data.unknownDimensions).toEqual([key]);
        const hint = `Remove "${key}" from filters and set since_period "2024" and until_period "2024", the range spanning the periods it names: ${BY_RANGE}`;
        expect(error.data.recovery.hint).toBe(hint);
        // The bounds render as code spans, so they read back without escapes.
        expect(text).toContain('set since_period "`2024`" and until_period "`2024`"');
        expect(text).not.toContain('Rename');
      });
    }

    it('quotes the range spanning several periods as the bounds to send', async () => {
      const { error, text } = await refused({ filters: { time: ['2024', '2019'] } });
      expect(error.data.recovery.hint).toBe(
        `Remove "time" from filters and set since_period "2019" and until_period "2024", the range spanning the periods it names: ${BY_RANGE}`,
      );
      expect(text).toContain(
        'Recovery: Remove "time" from filters and set since_period "`2019`" and until_period "`2024`"',
      );
    });

    it('quotes no bound when a value is not a period literal', async () => {
      const { error, text } = await refused({ filters: { time: ['2024-Q1', 'latest'] } });
      expect(error.data.recovery.hint).toBe(
        `Remove "time" from filters and select the periods with since_period/until_period: ${BY_RANGE}`,
      );
      expect(text).not.toContain('`');
    });

    for (const period of [{ since_period: '2020' }, { until_period: '2023' }]) {
      it(`says only to remove the key when ${Object.keys(period)[0]} is already set`, async () => {
        const { error, text } = await refused({ filters: { time: ['2024'] }, ...period });
        expect(error.data.recovery.hint).toBe(
          'Remove "time" from filters: since_period/until_period already select the periods.',
        );
        expect(text).toContain(
          'Recovery: Remove "time" from filters: since_period/until_period already select the periods.',
        );
      });
    }

    it('answers a time key beside another unknown key in one error whose hint covers both', async () => {
      const { error, text } = await refused({
        filters: { time: ['2019', '2024'], country: ['DE'] },
      });
      expect(error.message).toBe(
        `Filter names "time", "country", which are not dimensions of this dataset. Filterable dimensions, in key order: freq, unit, na_item, geo. ${TIME_SENTENCE}`,
      );
      expect(error.data.unknownDimensions).toEqual(['time', 'country']);
      const hint = `Remove "time" from filters and set since_period "2019" and until_period "2024", the range spanning the periods it names: ${BY_RANGE} Rename "country" to one of the dimensions the error lists.`;
      expect(error.data.recovery.hint).toBe(hint);
      expect(text).toContain('Rename "country" to one of the dimensions the error lists.');
    });

    it('names several time keys and several other keys together', async () => {
      const { error } = await refused({
        filters: { time: ['2019'], TIME_PERIOD: ['2024'], country: ['DE'], nation: ['FR'] },
      });
      expect(error.data.unknownDimensions).toEqual(['time', 'TIME_PERIOD', 'country', 'nation']);
      expect(error.data.recovery.hint).toBe(
        `Remove "time", "TIME_PERIOD" from filters and set since_period "2019" and until_period "2024", the range spanning the periods they name: ${BY_RANGE} Rename "country", "nation" each to one of the dimensions the error lists.`,
      );
    });

    it('keeps the rename hint and leaves the period inputs out of the message with no time key', async () => {
      const { error } = await refused({ filters: { country: ['DE'] } });
      expect(error.message).toBe(
        'Filter names "country", which is not a dimension of this dataset. Filterable dimensions, in key order: freq, unit, na_item, geo.',
      );
      expect(error.data.unknownDimensions).toEqual(['country']);
      expect(error.data.recovery.hint).toBe(
        'Rename each filter key the error names to one of the dimensions it lists.',
      );
    });
  });
});

// ---------------------------------------------------------------------------
// A queued extraction (#106): Eurostat answers a SUBMITTED ticket and serves the identical
// download minutes later. Real data and bulk services over a stubbed fetch.
// ---------------------------------------------------------------------------

/** The ticket Eurostat answered a monthly `DS-045409` download with on HTTP 200, verbatim. */
const QUEUE_TICKET = readFileSync(
  new URL('../fixtures/ds-045409-queue-ticket.xml', import.meta.url),
  'utf8',
);

describe('eurostatDownloadDataset — a queued extraction (#106)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(getEurostatBulkService).mockReturnValue(
      new EurostatBulkService({} as never, {} as never),
    );
    vi.mocked(getEurostatDataService).mockReturnValue(
      new EurostatDataService({} as never, {} as never),
    );
    setCanvas(undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const paths = () =>
    fetchMock.mock.calls.map(([input]) => decodeURIComponent(new URL(String(input)).pathname));
  /** Answer the structure read with `structure` and the data read with the ticket. */
  const serveTicket = (structure: string) =>
    fetchMock.mockImplementation(async (input: unknown) =>
      new URL(String(input)).pathname.includes('/sdmx/2.1/datastructure/')
        ? new Response(structure, { status: 200 })
        : new Response(QUEUE_TICKET, {
            status: 200,
            headers: { 'content-type': 'application/xml' },
          }),
    );
  const failureOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (
      result.structuredContent as {
        error: { code: number; data: Record<string, unknown>; message: string };
      }
    ).error;
  const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('\n');

  it('marks a filtered download retryable, offering the repeat beside the dimensions left open', async () => {
    serveTicket(
      readFileSync(
        new URL('../fixtures/comext/ds-045409-datastructure.xml', import.meta.url),
        'utf8',
      ),
    );
    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'DS-045409',
      filters: { freq: ['M'], reporter: ['FI', 'IE'], flow: ['2'] },
      since_period: '2026-07',
      until_period: '2026-09',
    });
    const error = failureOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toBe(
      'Eurostat is preparing the extraction of "DS-045409" in the background and has not served it yet: the SDMX endpoint answered with a "SUBMITTED" queue ticket instead of data.',
    );
    const hint =
      'Eurostat is preparing this extraction of "DS-045409" and serves the identical download once it is ready: repeat the call in a few minutes, or narrow it. Filter on partner, product, indicators — the dimensions of "DS-045409" this request left unfiltered — or narrow since_period/until_period.';
    expect(error.data).toEqual({ reason: 'async_queued', retryable: true, recovery: { hint } });
    const text = textOf(result);
    expect(text).toContain(`Recovery: ${hint}`);
    expect(text).toContain('(reason async_queued · retryable');
    expect(text).not.toContain('cannot be collected');
    // One structure read for the key, one data request: the server does not repeat it.
    expect(paths()).toEqual([
      expect.stringContaining('/sdmx/2.1/datastructure/ESTAT/DS-045409'),
      expect.stringContaining('/sdmx/2.1/data/DS-045409/M.FI+IE...2.'),
    ]);
  });

  it('reads the dimensions to name for an unfiltered download, after the one data request', async () => {
    serveTicket(sdmxDataStructureXml(DIMENSIONS.map((id, index) => ({ id, position: index + 1 }))));
    const result = await runToolContract(eurostatDownloadDataset, { dataset_code: 'nama_10_gdp' });
    const error = failureOf(result);
    expect(error.data).toMatchObject({
      reason: 'async_queued',
      retryable: true,
      recovery: {
        hint: 'Eurostat is preparing this extraction of "nama_10_gdp" and serves the identical download once it is ready: repeat the call in a few minutes, or narrow it. Filter on freq, unit, na_item, geo — the dimensions of "nama_10_gdp" this request left unfiltered — or narrow since_period/until_period.',
      },
    });
    expect(paths()).toEqual([
      expect.stringContaining('/sdmx/2.1/data/nama_10_gdp'),
      expect.stringContaining('/sdmx/2.1/datastructure/ESTAT/nama_10_gdp'),
    ]);
  });

  it('declares the reason retryable, with a recovery that offers the repeat and promises no fit', () => {
    const entry = eurostatDownloadDataset.errors?.find(({ reason }) => reason === 'async_queued');
    expect(entry).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable, retryable: true });
    expect(entry?.recovery).toBe(
      'Repeat the identical call in a few minutes, once Eurostat has prepared the extraction, or filter on the dimensions this download left unfiltered or narrow since_period/until_period.',
    );
    expect(entry?.when).toContain('serves the identical download minutes later');
    expect(entry?.when).toContain('The server sends the request once and does not repeat it.');
    expect(`${entry?.when} ${entry?.recovery}`).not.toMatch(/cannot be collected|time budget/);
  });
});

// ---------------------------------------------------------------------------
// An empty download on a canvas deployment — real bulk service, real canvas (#56)
// ---------------------------------------------------------------------------

/** The header-only TSV Eurostat answers `nama_10_gdp` CP_MEUR/B1GQ/DE 1975–1985 with. */
const HEADER_ONLY_TSV =
  'freq,unit,na_item,geo\\TIME_PERIOD\t1975 \t1976 \t1977 \t1978 \t1979 \t1980 \t1981 \t1982 \t1983 \t1984 \t1985 \n';

/**
 * A body that delivers `text` and then stays open, recording whether the reader
 * cancelled it. A download abandoned without cancelling holds its connection.
 */
function openBody(text: string): { body: ReadableStream<Uint8Array>; cancelled: () => boolean } {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { body, cancelled: () => cancelled };
}

describe('eurostatDownloadDataset — an empty download leaves every canvas untouched (#56)', () => {
  let canvas: DataCanvas;
  let teardown: () => Promise<void>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    ({ canvas, teardown } = withRealCanvas());
    // Loads the DuckDB binding once, so no single test pays for it against its timeout.
    await canvas.acquire(undefined, createMockContext({ tenantId: 'default' }));
  });
  afterAll(async () => {
    await teardown();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    setCanvas(canvas);
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(getEurostatBulkService).mockReturnValue(
      new EurostatBulkService({} as never, {} as never),
    );
    vi.mocked(getEurostatDataService).mockReturnValue({
      getDimensionOrder: vi.fn().mockResolvedValue(['freq', 'unit', 'na_item', 'geo']),
      getDatasetStatus: vi.fn().mockResolvedValue({ checked: true }),
      getEarlierGeoRegionVersions: vi
        .fn()
        .mockResolvedValue({ checked: true, versions: new Map() }),
    } as never);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const EMPTY_REQUEST = {
    dataset_code: 'nama_10_gdp',
    filters: { unit: ['CP_MEUR'], na_item: ['B1GQ'], geo: ['DE'] },
    since_period: '1975',
    until_period: '1985',
  };

  /** A canvas holding one staged table, made through the tool itself. */
  async function canvasWithOneTable(): Promise<{ canvasId: string; tableName: string }> {
    fetchMock.mockImplementationOnce(async () => new Response(UNE_TSV, { status: 200 }));
    const result = await runToolContract(eurostatDownloadDataset, { dataset_code: 'une_rt_m' });
    const { canvasId, tableName } = result.structuredContent as {
      canvasId: string;
      tableName: string;
    };
    return { canvasId, tableName };
  }

  it('fails no_results without acquiring a canvas when canvas_id is omitted', async () => {
    fetchMock.mockImplementationOnce(async () => new Response(HEADER_ONLY_TSV, { status: 200 }));
    const acquire = vi.spyOn(canvas, 'acquire');

    const result = await runToolContract(eurostatDownloadDataset, EMPTY_REQUEST);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: {
          reason: 'no_results',
          recovery: {
            hint: expect.stringContaining('since_period "1975" and until_period "1985"'),
          },
        },
      },
    });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain('Recovery:');
    expect(acquire).not.toHaveBeenCalled();
  });

  it('stages nothing on a caller-supplied canvas', async () => {
    const { canvasId, tableName } = await canvasWithOneTable();
    fetchMock.mockImplementationOnce(async () => new Response(HEADER_ONLY_TSV, { status: 200 }));

    const result = await runToolContract(eurostatDownloadDataset, {
      ...EMPTY_REQUEST,
      canvas_id: canvasId,
    });

    expect(result.structuredContent).toMatchObject({ error: { data: { reason: 'no_results' } } });
    const instance = await canvas.acquire(canvasId, createMockContext({ tenantId: 'default' }));
    expect((await instance.describe()).map((t) => t.name)).toEqual([tableName]);
  });

  it('reports no_results, not canvas_not_found, for an unknown canvas_id', async () => {
    fetchMock.mockImplementationOnce(async () => new Response(HEADER_ONLY_TSV, { status: 200 }));
    const result = await runToolContract(eurostatDownloadDataset, {
      ...EMPTY_REQUEST,
      canvas_id: 'Zz9Zz9Zz9Z',
    });
    expect(result.structuredContent).toMatchObject({ error: { data: { reason: 'no_results' } } });
  });

  it('still stages a download that yields rows onto the caller-supplied canvas', async () => {
    const { canvasId, tableName } = await canvasWithOneTable();
    fetchMock.mockImplementationOnce(async () => new Response(UNE_TSV, { status: 200 }));

    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'une_rt_m',
      canvas_id: canvasId,
    });

    expect(result.structuredContent).toMatchObject({ canvasId, rowCount: 2, stagedRowCount: 2 });
    const instance = await canvas.acquire(canvasId, createMockContext({ tenantId: 'default' }));
    expect((await instance.describe()).map((t) => t.name).sort()).toEqual(
      [tableName, (result.structuredContent as { tableName: string }).tableName].sort(),
    );
  });

  it('cancels the response body when staging fails on an unknown canvas_id', async () => {
    const { body, cancelled } = openBody(UNE_TSV);
    fetchMock.mockImplementationOnce(async () => new Response(body, { status: 200 }));

    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'une_rt_m',
      canvas_id: 'Zz9Zz9Zz9Z',
    });

    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'canvas_not_found' } },
    });
    expect(cancelled()).toBe(true);
  });

  it('carries its declared canvas_not_found recovery on both surfaces, not the canvas service hint', async () => {
    const declared = eurostatDownloadDataset.errors?.find(
      (e) => e.reason === 'canvas_not_found',
    )?.recovery;
    expect(declared).toContain('Omit canvas_id');
    fetchMock.mockImplementationOnce(async () => new Response(UNE_TSV, { status: 200 }));

    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'une_rt_m',
      canvas_id: 'Zz9Zz9Zz9Z',
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'canvas_not_found', canvasId: 'Zz9Zz9Zz9Z', recovery: { hint: declared } },
      },
    });
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect(text).toContain(`Recovery: ${declared}`);
    expect(text).not.toContain('stage fresh data');
  });

  it('ignores an unknown canvas_id on a deployment without a canvas', async () => {
    setCanvas(undefined);
    fetchMock.mockImplementationOnce(async () => new Response(UNE_TSV, { status: 200 }));

    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'une_rt_m',
      canvas_id: 'Zz9Zz9Zz9Z',
    });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ rowCount: 2 });
    expect(result.structuredContent).not.toHaveProperty('canvasId');
  });
});

describe('eurostatDownloadDataset — local transfer limits on both surfaces (#72, #76)', () => {
  beforeEach(() => {
    setCanvas(undefined);
    vi.mocked(getEurostatBulkService).mockReturnValue(
      new EurostatBulkService({} as never, {} as never),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([10, 22, 25, 40])(
    'discloses an accepted %s-byte prefix or a local budget failure',
    async (budget) => {
      vi.spyOn(serverConfig, 'getServerConfig').mockReturnValue({
        ...serverConfig.getServerConfig(),
        bulkMaxBytes: budget,
      });
      const requests: Request[] = [];
      let cancelled = false;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          requests.push(new Request(input, init));
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(
                  new TextEncoder().encode('geo\\TIME_PERIOD\t2024 \nDE\t42 \nFR\t43 \nIT\t44 \n'),
                );
              },
              cancel() {
                cancelled = true;
              },
            }),
          );
        }),
      );
      const result = await runToolContract(eurostatDownloadDataset, { dataset_code: 'x' });
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      if (budget === 40) {
        expect(result.structuredContent).toMatchObject({
          budgetExceeded: true,
          bytesRead: 40,
          rowCount: 2,
          observations: [
            { geo: 'DE', obs_value: 42 },
            { geo: 'FR', obs_value: 43 },
          ],
          notice: expect.stringContaining('filters'),
        });
        expect(text).toContain('40 bytes decoded');
        expect(text).toContain('these 2 rows are the start of');
      } else {
        // The service throw carries no hint, so the contract's recovery is what reaches the wire.
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: {
              reason: 'byte_budget_exceeded',
              maxBytes: budget,
              bytesRead: budget,
              rowCount: 0,
              recovery: {
                hint: 'Add dimension filters or narrow since_period/until_period so the first rows arrive within the byte budget.',
              },
            },
          },
        });
        expect(text).toContain('byte_budget_exceeded');
        expect(text).toContain(`${budget}-byte`);
      }
      expect(text).toContain('since_period/until_period');
      expect(text).not.toContain('EUROSTAT_');
      expect(cancelled).toBe(true);
      expect(requests).toHaveLength(1);
    },
  );

  /**
   * The time budget (#108). Each case runs on fake timers with the budget set well apart from
   * every other deadline in play, and checks the call is open 1 ms before the budget's end
   * and settled at it, so the outcome is the budget's.
   */
  describe('the time budget (#108)', () => {
    const BUDGET_MS = 50_000;
    const HEADER = 'geo\\TIME_PERIOD\t2024 \n';
    const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
      result.content.map((block) => block.text ?? '').join('\n');
    const hintOf = (result: { structuredContent?: unknown }) =>
      (result.structuredContent as { error: { data: { recovery: { hint: string } } } }).error.data
        .recovery.hint;

    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(serverConfig, 'getServerConfig').mockReturnValue({
        ...serverConfig.getServerConfig(),
        bulkTimeoutMs: BUDGET_MS,
        requestTimeoutMs: 30_000,
      });
    });

    /** A data body that sends `chunks`, then stalls until its request is aborted. */
    const stallingBody = (request: Request, chunks: string[]) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
            request.signal.addEventListener(
              'abort',
              () => controller.error(request.signal.reason),
              { once: true },
            );
          },
        }),
      );

    /**
     * Run the call to 1 ms before the budget's end, check it is open, then to the end. With a
     * canvas, staging finishes on the engine's own threads after the cut, which fake timers
     * do not drive, so only the call without one is checked settled at the budget.
     */
    async function settleAtBudget(input: Record<string, unknown>, staging = false) {
      let settled = false;
      const pending = runToolContract(eurostatDownloadDataset, {
        dataset_code: 'x',
        ...input,
      }).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(BUDGET_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      if (!staging) expect(settled).toBe(true);
      return pending;
    }

    it('keeps the rows read when the budget ends the transfer, on both surfaces', async () => {
      const requests: Request[] = [];
      const chunks = [HEADER, 'DE\t42 \nFR\t43 \n', 'IT\t4'];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const request = new Request(input, init);
          requests.push(request);
          return stallingBody(request, chunks);
        }),
      );
      const result = await settleAtBudget({});
      const bytes = new TextEncoder().encode(chunks.join('')).length;

      expect(result.structuredContent).toMatchObject({
        budgetExceeded: true,
        bytesRead: bytes,
        rowCount: 2,
        observations: [
          { geo: 'DE', obs_value: 42 },
          { geo: 'FR', obs_value: 43 },
        ],
      });
      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toContain(
        `The 50-second time budget of this call ended the transfer after ${bytes} bytes, so these 2 rows are the start of "x" and not all of it.`,
      );
      expect(notice).toContain('a repeat call can stop at a different row');
      expect(notice).toContain('dimension filters or a since_period/until_period range');
      expect(notice).not.toContain('byte budget');
      expect(notice).not.toContain('EUROSTAT_');
      const text = textOf(result);
      expect(text).toContain(`**Transfer:** ${bytes} bytes decoded`);
      expect(text).toContain('**Budget exceeded:** true — these rows are the start of the dataset');
      expect(text).toContain('The 50-second time budget of this call ended the transfer');
      expect(requests).toHaveLength(1);
      expect(requests[0]?.signal.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('stages the rows the budget kept on a canvas', async () => {
      const { canvas, teardown } = withRealCanvas();
      try {
        vi.stubGlobal(
          'fetch',
          vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
            stallingBody(new Request(input, init), [HEADER, 'DE\t42 \nFR\t43 \n', 'IT\t4']),
          ),
        );
        const result = await settleAtBudget({}, true);
        const staged = result.structuredContent as {
          canvasId: string;
          stagedRowCount: number;
          tableName: string;
        };
        expect(result.structuredContent).toMatchObject({
          budgetExceeded: true,
          rowCount: 2,
          stagedRowCount: 2,
        });
        vi.useRealTimers();
        const instance = await canvas.acquire(
          staged.canvasId,
          createMockContext({ tenantId: 'default' }),
        );
        const read = await instance.query(`SELECT geo, obs_value FROM ${staged.tableName}`);
        expect(read.rows).toEqual([
          { geo: 'DE', obs_value: 42 },
          { geo: 'FR', obs_value: 43 },
        ]);
      } finally {
        await teardown();
      }
    });

    it("fails as retry_deadline_exceeded with the data endpoint's hint when no row came before the budget", async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
          stallingBody(new Request(input, init), [HEADER, 'DE\t4']),
        ),
      );
      const result = await settleAtBudget({});

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.Timeout,
          data: { reason: 'retry_deadline_exceeded', deadlineMs: BUDGET_MS, elapsedMs: BUDGET_MS },
        },
      });
      const hint = hintOf(result);
      expect(hint).toContain('"x"');
      expect(hint).toContain("read no row within this call's time budget");
      expect(textOf(result)).toContain(`Recovery: ${hint}`);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("counts a filtered download's structure read against the budget", async () => {
      vi.mocked(getEurostatDataService).mockReturnValue(
        new EurostatDataService({} as never, {} as never),
      );
      const paths: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const request = new Request(input, init);
          const { pathname } = new URL(request.url);
          paths.push(pathname);
          if (pathname.includes('/sdmx/2.1/datastructure/')) {
            await new Promise<void>((resolve) => setTimeout(resolve, 20_000));
            return new Response(sdmxDataStructureXml(), { status: 200 });
          }
          return stallingBody(request, ['geo\\TIME_PERIOD\t2024 \n', 'DE\t42 \n']);
        }),
      );
      // Open at 49,999 ms and settled at 50,000: the 20 s read came out of the budget.
      const result = await settleAtBudget({
        dataset_code: 'earn_ses_annual',
        filters: { geo: ['DE'] },
      });

      expect(result.structuredContent).toMatchObject({ budgetExceeded: true, rowCount: 1 });
      const dataAndStructure = paths.filter(
        (p) => !p.includes('/sdmx/2.1/dataflow/') && !p.includes('/sdmx/2.1/codelist/'),
      );
      expect(dataAndStructure).toHaveLength(2);
      expect(dataAndStructure[0]).toContain('/sdmx/2.1/datastructure/');
      expect(paths.some((p) => p.includes('/sdmx/2.1/dataflow/'))).toBe(true);
    });

    it('cuts the structure read to what is left of a budget shorter than its own deadline', async () => {
      vi.mocked(getEurostatDataService).mockReturnValue(
        new EurostatDataService({} as never, {} as never),
      );
      vi.spyOn(serverConfig, 'getServerConfig').mockReturnValue({
        ...serverConfig.getServerConfig(),
        bulkTimeoutMs: 10_000,
        requestTimeoutMs: 30_000,
      });
      const fetchMock = vi.fn(
        (_input: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      );
      vi.stubGlobal('fetch', fetchMock);
      let settled = false;
      const pending = runToolContract(eurostatDownloadDataset, {
        dataset_code: 'earn_ses_annual',
        filters: { geo: ['DE'] },
      }).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      const result = await pending;

      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.Timeout,
          data: { reason: 'retry_deadline_exceeded', deadlineMs: 10_000 },
        },
      });
      expect(hintOf(result)).toContain('SDMX structure endpoint');
      // The read never answered, so no data request followed it.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('keeps a cancellation mid-body a cancellation (characterization)', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
          stallingBody(new Request(input, init), [HEADER, 'DE\t42 \n']),
        ),
      );
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 1_000);
      const pending = runToolContract(
        eurostatDownloadDataset,
        { dataset_code: 'x' },
        { context: { signal: controller.signal } },
      );
      await vi.advanceTimersByTimeAsync(BUDGET_MS);
      const result = await pending;

      expect(result.isError).toBe(true);
      expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
        JsonRpcErrorCode.RequestCancelled,
      );
      expect(result.structuredContent).not.toHaveProperty('budgetExceeded');
    });

    it('is stated, with no environment variable, wherever the definition names a budget', () => {
      const output = eurostatDownloadDataset.output.shape;
      const deadline = eurostatDownloadDataset.errors?.find(
        ({ reason }) => reason === 'retry_deadline_exceeded',
      );
      const description = eurostatDownloadDataset.description ?? '';
      expect(description).toContain('a time budget counted from the start of the call');
      expect(description).toContain('returns after about 55 seconds');
      expect(output.budgetExceeded.description).toContain('the time budget counted from the start');
      expect(output.bytesRead.description).toContain('the time budget did');
      expect(deadline?.when).toContain("The call's time budget (55 seconds by default");
      expect(deadline?.when).toContain('keeps the rows as a prefix with budgetExceeded');
      const budget = eurostatDownloadDataset.errors?.find(
        ({ reason }) => reason === 'byte_budget_exceeded',
      );
      for (const text of [
        description,
        output.budgetExceeded.description,
        output.bytesRead.description,
        deadline?.when,
        budget?.when,
        budget?.recovery,
      ]) {
        expect(text).not.toContain('EUROSTAT_');
      }
    });
  });

  describe('a body that breaks off mid-transfer', () => {
    /** A data body that sends a header and two rows, then fails as a dropped connection. */
    const brokenFetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode('geo\\TIME_PERIOD\t2024 \nDE\t42 \nFR\t43 \n'),
              );
            },
            pull(controller) {
              controller.error(new TypeError('terminated'));
            },
          }),
        ),
    );

    it.each([
      ['while the rows are staged on a canvas', true],
      ['while the rows are drained without a canvas', false],
    ])("takes the data endpoint's contract mapping %s", async (_label, withCanvas) => {
      const real = withCanvas ? withRealCanvas() : undefined;
      try {
        vi.stubGlobal('fetch', brokenFetch);
        const result = await runToolContract(eurostatDownloadDataset, { dataset_code: 'x' });

        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ServiceUnavailable,
            data: { reason: 'upstream_fault', retryable: true },
          },
        });
        const error = (result.structuredContent as { error: { message: string } }).error;
        expect(error.message).toContain('broke off the body of "x"');
        const hint = (
          result.structuredContent as { error: { data: { recovery: { hint: string } } } }
        ).error.data.recovery.hint;
        expect(hint).toBe(
          `Eurostat's SDMX data endpoint broke off the body of "x" before it ended — an upstream failure, not a fault in the request. Retry in a few minutes, or narrow the request with dimension filters so less has to stream.`,
        );
        expect(
          result.content.map((block) => ('text' in block ? block.text : '')).join('\n'),
        ).toContain(`Recovery: ${hint}`);
      } finally {
        await real?.teardown();
      }
    });
  });
});

describe('eurostatDownloadDataset — enrichment trailer', () => {
  it('renders the bulk request as markdown, not a JSON blob', () => {
    const render = eurostatDownloadDataset.enrichmentTrailer?.appliedQuery?.render;
    expect(render).toBeTypeOf('function');
    const text = render?.({
      filters: { geo: ['AT', 'DE'] },
      sincePeriod: '2022',
      url: 'https://example.invalid/x',
    } as never);
    expect(text).toContain('geo=[AT, DE]');
    expect(text).toContain('2022');
    expect(text).toContain('https://example.invalid/x');
  });

  it('says so plainly when no filter was applied', () => {
    const render = eurostatDownloadDataset.enrichmentTrailer?.appliedQuery?.render;
    const text = render?.({ filters: {}, url: 'https://example.invalid/x' } as never);
    expect(text).toContain('whole dataset');
  });
});

/** Every TSV and fault below is a live reply to the bounds its test sends. */
describe('eurostatDownloadDataset — what Eurostat keeps of a period range (#84, #88)', () => {
  const NAMA_2023_2024 =
    'freq,unit,na_item,geo\\TIME_PERIOD\t2023 \t2024 \r\nA,CP_MEUR,B1GQ,DE\t4254930.0 p\t4386940.0 p\r\n';
  const NAMA_2022_2023 =
    'freq,unit,na_item,geo\\TIME_PERIOD\t2022 \t2023 \r\nA,CP_MEUR,B1GQ,DE\t4010630.0 \t4254930.0 p\r\n';
  const NAMA_2024_2025 =
    'freq,unit,na_item,geo\\TIME_PERIOD\t2024 \t2025 \r\nA,CP_MEUR,B1GQ,DE\t4386940.0 p\t4529710.0 p\r\n';
  const NRG_FROM_S2 =
    'freq,siec,nrg_cons,unit,tax,currency,geo\\TIME_PERIOD\t2022-S2 \t2023-S1 \t2023-S2 \r\nS,E7000,KWH2500-4999,KWH,I_TAX,EUR,DE\t0.3357 \t0.4125 \t0.4020 \r\n';
  const NRG_FROM_S1 =
    'freq,siec,nrg_cons,unit,tax,currency,geo\\TIME_PERIOD\t2022-S1 \t2022-S2 \t2023-S1 \t2023-S2 \r\nS,E7000,KWH2500-4999,KWH,I_TAX,EUR,DE\t0.3279 \t0.3357 \t0.4125 \t0.4020 \r\n';
  const DS_HEADER_ONLY = 'freq,reporter,partner,product,flow,indicators\\TIME_PERIOD\t\r\n';
  const RATES = 'freq,statinfo,unit,currency\\TIME_PERIOD';
  const WEDNESDAY_THURSDAY = `${RATES}\t2022-06-15 \t2022-06-16 \r\nD,AVG,NAC,USD\t1.0431 \t1.0400 \r\n`;
  const MONDAY_ONLY = `${RATES}\t2022-06-20 \r\nD,AVG,NAC,USD\t1.0517 \r\n`;

  const tsv = (name: string) =>
    readFileSync(new URL(`../fixtures/${name}.tsv`, import.meta.url), 'utf8');
  const fault150 = (tail: string) =>
    soapFault(
      '150',
      `INVALID_QUERY_DIMENSION_VALUE: Query is invalid as per its structure&apos;s definition. The following values for dimension are not allowed: ${tail}`,
    );
  const inside = (literal: string, label: string, period: string, bound = 'since_period') =>
    `${bound} "${literal}" falls inside ${label} period ${period}, which Eurostat excludes: it keeps only periods wholly inside the range. ${bound} "${period}" includes that period if this slice has it.`;

  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(getEurostatBulkService).mockReturnValue(
      new EurostatBulkService({} as never, {} as never),
    );
    setCanvas(undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const download = (
    body: string,
    dataset_code: string,
    since_period: string,
    until_period: string,
    status = 200,
  ) => {
    fetchMock.mockImplementationOnce(async () => new Response(body, { status }));
    return runToolContract(eurostatDownloadDataset, { dataset_code, since_period, until_period });
  };
  const requested = (): URL => new URL(String(fetchMock.mock.calls[0]?.[0]));
  const text = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content.map((block) => block.text ?? '').join('\n');
  const noticeOf = (result: { structuredContent?: unknown }) =>
    (result.structuredContent as { notice?: string }).notice ?? '';
  const failureOf = (result: { structuredContent?: unknown }) => {
    const { error } = result.structuredContent as {
      error: { data: { reason: string; recovery: { hint: string } }; message: string };
    };
    return { hint: error.data.recovery.hint, message: error.message, reason: error.data.reason };
  };

  describe('a bound that falls inside a period, on a success', () => {
    for (const [label, body, dataset, since, until, rowCount, notice] of [
      [
        'annual data (step 1)',
        NAMA_2023_2024,
        'nama_10_gdp',
        '2022-06',
        '2024',
        2,
        inside('2022-06', 'annual', '2022'),
      ],
      [
        'semester data (step 4)',
        NRG_FROM_S2,
        'nrg_pc_204',
        '2022-06',
        '2023',
        3,
        inside('2022-06', 'semester', '2022-S1'),
      ],
      [
        'a coarser bound on weekly data',
        tsv('demo-r-mwk-ts-de-2022-to-2023'),
        'demo_r_mwk_ts',
        '2022',
        '2023',
        104,
        inside('2022', 'weekly', '2021-W52'),
      ],
      [
        'annual only on mixed frequencies',
        tsv('comext/ds-045409-de-fr-2023-06-to-2024'),
        'DS-045409',
        '2023-06',
        '2024',
        40,
        inside('2023-06', 'annual', '2023'),
      ],
    ] as const) {
      it(`names it on ${label}, on both surfaces and with the same rows`, async () => {
        const result = await download(body, dataset, since, until);
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({ rowCount });
        expect(noticeOf(result)).toContain(notice);
        expect(text(result)).toContain(notice);
        expect(requested().searchParams.get('startPeriod')).toBe(since);
        expect(requested().searchParams.get('endPeriod')).toBe(until);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });
    }

    for (const [label, body, dataset, since, until] of [
      ['a year on annual data', NAMA_2022_2023, 'nama_10_gdp', '2022', '2023'],
      ['a month starting a semester', NRG_FROM_S1, 'nrg_pc_204', '2022-01', '2023'],
      [
        'an annual period the header hides',
        tsv('comext/ds-045409-de-fr-2023-06-to-2023-12'),
        'DS-045409',
        '2023-06',
        '2023-12',
      ],
    ] as const) {
      it(`stays silent for ${label}`, async () => {
        const result = await download(body, dataset, since, until);
        expect(result.isError).not.toBe(true);
        expect(noticeOf(result)).not.toContain('falls inside');
        expect(text(result)).not.toContain('falls inside');
      });
    }

    it('decides from the bound alone, the TSV reporting no coverage', async () => {
      const result = await download(NAMA_2024_2025, 'nama_10_gdp', '2024', '2031-06');
      expect(noticeOf(result)).toContain(inside('2031-06', 'annual', '2031', 'until_period'));
    });

    it('stays silent with no bound', async () => {
      fetchMock.mockImplementationOnce(async () => new Response(NAMA_2022_2023, { status: 200 }));
      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: 'nama_10_gdp',
      });
      expect(noticeOf(result)).not.toContain('falls inside');
    });

    it('quotes the literal as the caller sent it, trimmed', async () => {
      const result = await download(NAMA_2023_2024, 'nama_10_gdp', ' 2022-Q02 ', '2024');
      expect(requested().searchParams.get('startPeriod')).toBe('2022-Q2');
      expect(noticeOf(result)).toContain(inside('2022-Q02', 'annual', '2022'));
    });

    it('keeps the staging sentences beside the notice', async () => {
      const result = await download(NAMA_2023_2024, 'nama_10_gdp', '2022-06', '2024');
      expect(noticeOf(result)).toContain('without a dataframe canvas');
    });
  });

  describe('fault 150 on the period range', () => {
    const RANGE_HINT =
      'Eurostat keeps only periods wholly inside the range, so a bound that falls inside a period excludes it, and a range outside the dataset\'s coverage selects nothing. List the periods "nama_10_gdp" publishes with eurostat_get_dimension_values, dimension "time", then set since_period/until_period on them.';

    for (const [label, tail, since, until] of [
      [
        'both bounds (step 3)',
        'TIME_PERIOD: &gt;=2022-06-01 and &lt;=2023-06-30.',
        '2022-06',
        '2023-06',
      ],
      [
        'a range past coverage',
        'TIME_PERIOD: &gt;=2030-01-01 and &lt;=2031-12-31.',
        '2030',
        '2031',
      ],
    ] as const) {
      it(`keeps invalid_dimension, about the range: ${label}`, async () => {
        const result = await download(fault150(tail), 'nama_10_gdp', since, until, 400);
        const failure = failureOf(result);
        expect(failure.reason).toBe('invalid_dimension');
        expect(failure.message).toBe(
          'Eurostat rejected the period range for "nama_10_gdp": it selects no period of the dataset (fault 150).',
        );
        expect(failure.hint).toBe(RANGE_HINT);
        expect(text(result)).toContain(failure.hint);
      });
    }

    for (const tail of ['GEO=QQ.', 'GEO=QQ, UNIT=FAKE.', 'REPORTER=QQ.', 'GEO=TIME_PERIOD:.']) {
      it(`keeps the filter hint for ${tail}`, async () => {
        const failure = failureOf(
          await download(fault150(tail), 'nama_10_gdp', '2022', '2023', 400),
        );
        expect(failure.reason).toBe('invalid_dimension');
        expect(failure.hint).toBe(
          'Check the dimension codes for "nama_10_gdp" with eurostat_get_dataset_info and their values with eurostat_get_dimension_values, and keep since_period/until_period inside the dataset\'s coverage.',
        );
      });
    }

    it('never shows a one-day caller the next day it did not send', async () => {
      const result = await download(
        fault150('TIME_PERIOD: &gt;=2022-06-15 and &lt;=2022-06-16.'),
        'nama_10_gdp',
        '2022-06-15',
        '2022-06-15',
        400,
      );
      const failure = failureOf(result);
      expect(failure.reason).toBe('invalid_dimension');
      expect(failure.hint).toBe(RANGE_HINT);
      expect(`${failure.message} ${failure.hint} ${text(result)}`).not.toContain('2022-06-16');
    });

    it('treats a Saturday the same way, its Sunday published nothing either', async () => {
      const failure = failureOf(
        await download(
          fault150('TIME_PERIOD: &gt;=2022-06-18 and &lt;=2022-06-19.'),
          'ert_bil_eur_d',
          '2022-06-18',
          '2022-06-18',
          400,
        ),
      );
      expect(failure.reason).toBe('invalid_dimension');
      expect(failure.message).toContain('selects no period');
    });
  });

  describe('a table with no rows', () => {
    it('fails a header-only table as no_results, with the rule in its hint', async () => {
      const result = await download(DS_HEADER_ONLY, 'DS-045409', '2023-06', '2023-12');
      const failure = failureOf(result);
      expect(failure.reason).toBe('no_results');
      expect(failure.hint).toContain('Eurostat keeps only periods wholly inside the range');
      expect(failure.hint).toContain('since_period "2023-06" and until_period "2023-12"');
      expect(text(result)).toContain('Eurostat keeps only periods wholly inside the range');
    });

    it('fails a one-day download whose reply holds only the next day the same way', async () => {
      const result = await download(MONDAY_ONLY, 'ert_bil_eur_d', '2022-06-19', '2022-06-19');
      const failure = failureOf(result);
      expect(failure.reason).toBe('no_results');
      expect(failure.hint).toContain('since_period "2022-06-19" and until_period "2022-06-19"');
      expect(`${failure.message} ${failure.hint}`).not.toContain('2022-06-20');
    });
  });

  describe('a one-day range', () => {
    for (const [since, until] of [
      ['2022-06-15', '2022-06-15'],
      ['2022-D166', '2022-D166'],
      ['2022-06-15', '2022-D166'],
    ] as const) {
      it(`returns the one row for ${since} to ${until} (#88 step 2)`, async () => {
        const result = await download(WEDNESDAY_THURSDAY, 'ert_bil_eur_d', since, until);
        expect(requested().searchParams.get('startPeriod')).toBe('2022-06-15');
        expect(requested().searchParams.get('endPeriod')).toBe('2022-06-16');
        expect(result.structuredContent).toMatchObject({
          rowCount: 1,
          missingCount: 0,
          totalCount: 1,
          periodRange: { start: '2022-06-15', end: '2022-06-15' },
        });
        const { observations } = result.structuredContent as {
          observations: Array<{ time: string }>;
        };
        expect(observations.map((row) => row.time)).toEqual(['2022-06-15']);
        expect(text(result)).toContain('**Rows:** 1 (0 missing) | **Absent cells:** 0');
        expect(text(result)).not.toMatch(/time=2022-06-16/);
      });
    }

    it('echoes the bounds as the caller set them, and the request as it went out', async () => {
      const result = await download(WEDNESDAY_THURSDAY, 'ert_bil_eur_d', '2022-D166', '2022-06-15');
      const { appliedQuery } = result.structuredContent as {
        appliedQuery: { sincePeriod: string; untilPeriod: string; url: string };
      };
      expect(appliedQuery.sincePeriod).toBe('2022-D166');
      expect(appliedQuery.untilPeriod).toBe('2022-06-15');
      expect(appliedQuery.url).toContain('endPeriod=2022-06-16');
    });

    it('leaves two consecutive days as the bounds (#88 step 4)', async () => {
      const result = await download(
        WEDNESDAY_THURSDAY,
        'ert_bil_eur_d',
        '2022-06-15',
        '2022-06-16',
      );
      expect(requested().searchParams.get('startPeriod')).toBe('2022-06-15');
      expect(requested().searchParams.get('endPeriod')).toBe('2022-06-16');
      expect(result.structuredContent).toMatchObject({ rowCount: 2 });
    });

    it('stages the day alone', async () => {
      const { canvas, teardown } = withRealCanvas();
      try {
        setCanvas(canvas);
        fetchMock.mockImplementationOnce(
          async () => new Response(WEDNESDAY_THURSDAY, { status: 200 }),
        );
        const ctx = createMockContext({
          errors: eurostatDownloadDataset.errors,
          tenantId: 'default',
        });
        const result = await eurostatDownloadDataset.handler(
          eurostatDownloadDataset.input.parse({
            dataset_code: 'ert_bil_eur_d',
            since_period: '2022-06-15',
            until_period: '2022-06-15',
          }),
          ctx,
        );
        expect(result.stagedRowCount).toBe(1);
        const instance = await canvas.acquire(result.canvasId, ctx);
        const staged = await instance.query(
          `SELECT time, obs_value FROM ${result.tableName} ORDER BY time`,
        );
        expect(staged.rows).toEqual([{ time: '2022-06-15', obs_value: 1.0431 }]);
      } finally {
        await teardown();
      }
    });
  });

  describe('the descriptions', () => {
    const since = eurostatDownloadDataset.input.shape.since_period.description ?? '';
    const until = eurostatDownloadDataset.input.shape.until_period.description ?? '';

    it('state the wholly-inside rule on since_period, and name it from until_period', () => {
      expect(since).toContain(
        'Eurostat keeps only periods wholly inside the range, per frequency: a bound that falls inside a period excludes it',
      );
      expect(until).toContain('under the wholly-inside rule of since_period');
    });

    it('state what a one-day range selects, leaving the request it sends to appliedQuery.url', () => {
      expect(since).toContain(
        'A one-day range (both bounds on the same day) selects that day alone.',
      );
      expect(eurostatDownloadDataset.enrichment?.appliedQuery.shape.url.description).toContain(
        'A one-day range asks for that day and the next',
      );
    });

    it('claim no mapping, name no request parameter, and offer no range that holds nothing as a working example', () => {
      for (const description of [since, until]) {
        expect(description).not.toMatch(/mapped onto/);
        expect(description).not.toMatch(/sent as|startPeriod|endPeriod/);
        expect(description).not.toMatch(/"2020-06" to "2020"/);
      }
    });
  });
});

/**
 * An unflagged `:` (no flag, no status, no text) is a period its series lacks. The
 * recorded body is `nama_10_gdp` DE+FR, CP_MEUR, B1GQ, 1975–1995: Germany starts in 1991,
 * so its 16 earlier cells are bare `:`. The mixed-frequency `DS-045409` body pads each
 * series with bare `:` at the other frequency's periods.
 */
describe('eurostatDownloadDataset — unflagged ":" rows (#90, #93)', () => {
  const NAMA_DE_FR = readFileSync(
    new URL('../fixtures/nama-10-gdp-de-fr-1975-to-1995.tsv', import.meta.url),
    'utf8',
  );
  const NAMA_DE = NAMA_DE_FR.split('\n').slice(0, 2).join('\n');
  const MIXED = readFileSync(
    new URL('../fixtures/comext/ds-045409-de-fr-2023-06-to-2024.tsv', import.meta.url),
    'utf8',
  );
  const WEDNESDAY_UNFLAGGED =
    'freq,statinfo,unit,currency\\TIME_PERIOD\t2022-06-15 \t2022-06-16 \r\nD,AVG,NAC,USD\t: \t1.0400 \r\n';

  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(getEurostatBulkService).mockReturnValue(
      new EurostatBulkService({} as never, {} as never),
    );
    setCanvas(undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const download = (body: string, input: Record<string, unknown> = {}) => {
    fetchMock.mockImplementationOnce(async () => new Response(body, { status: 200 }));
    return runToolContract(eurostatDownloadDataset, {
      dataset_code: 'nama_10_gdp',
      since_period: '1975',
      until_period: '1995',
      ...input,
    });
  };
  const text = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content.map((block) => block.text ?? '').join('\n');
  const noticeOf = (result: { structuredContent?: unknown }) =>
    (result.structuredContent as { notice?: string }).notice ?? '';

  describe('what the counts already are (characterization)', () => {
    it('counts every unflagged ":" as a row and as missing', async () => {
      const result = await download(NAMA_DE_FR);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        rowCount: 42,
        missingCount: 16,
        totalCount: 42,
        periodRange: { start: '1975', end: '1995' },
      });
    });

    it('stages each unflagged ":" as a null row with no flag or status', async () => {
      const { canvas, teardown } = withRealCanvas();
      try {
        setCanvas(canvas);
        fetchMock.mockImplementationOnce(async () => new Response(NAMA_DE_FR, { status: 200 }));
        const ctx = createMockContext({
          errors: eurostatDownloadDataset.errors,
          tenantId: 'default',
        });
        const result = await eurostatDownloadDataset.handler(
          eurostatDownloadDataset.input.parse({ dataset_code: 'nama_10_gdp' }),
          ctx,
        );
        expect(result.stagedRowCount).toBe(42);
        const instance = await canvas.acquire(result.canvasId, ctx);
        const staged = await instance.query(
          `SELECT geo, min(time) AS first, max(time) AS last, count(*) AS n FROM ${result.tableName} WHERE obs_value IS NULL AND obs_flag IS NULL AND conf_status IS NULL GROUP BY geo`,
        );
        expect(staged.rows).toEqual([{ geo: 'DE', first: '1975', last: '1990', n: '16' }]);
        const [table] = await instance.describe(
          result.tableName ? { tableName: result.tableName } : {},
        );
        expect(table?.columns.map((c) => c.name)).toEqual([
          ...DIMENSIONS,
          'time',
          'obs_value',
          'obs_flag',
          'obs_flag_label',
          'conf_status',
          'conf_status_label',
        ]);
      } finally {
        await teardown();
      }
    });

    it('keeps the cross-frequency padding of a mixed-frequency slice as rows', async () => {
      const result = await download(MIXED, {
        dataset_code: 'DS-045409',
        since_period: '2023-06',
        until_period: '2024',
      });
      expect(result.structuredContent).toMatchObject({ rowCount: 40, missingCount: 20 });
    });
  });

  const ABSENT_16_OF_42 =
    '16 of the 42 downloaded rows (absentCellCount) are periods their series lacks, not observations: unflagged ":" cells, obs_value null with no flag, status or text.';
  const MIXED_SENTENCE =
    'Frequencies are mixed in this slice, and the TSV gives every series a column for each period of each frequency, so a series also holds unflagged ":" rows (obs_value null with no flag, status or text) at the periods of a frequency it does not carry: they are not observations, and absentCellCount leaves them out.';

  describe('absentCellCount (#90)', () => {
    it('reports the periods a series lacks on both surfaces, leaving the other counts as they were', async () => {
      const result = await download(NAMA_DE_FR);
      expect(result.structuredContent).toMatchObject({
        absentCellCount: 16,
        rowCount: 42,
        missingCount: 16,
        totalCount: 42,
      });
      expect(text(result)).toContain('**Rows:** 42 (16 missing) | **Absent cells:** 16');
      expect(noticeOf(result)).toContain(ABSENT_16_OF_42);
      expect(text(result)).toContain(ABSENT_16_OF_42);
      expect(noticeOf(result)).toContain(
        'This deployment runs without a dataframe canvas, so nothing was staged: only the 25 rows returned inline are retained, and the other 17 were counted and discarded.',
      );
      expect(noticeOf(result)).not.toContain('Frequencies are mixed');
    });

    it('names a single period in the singular', async () => {
      const result = await download(
        'freq,geo\\TIME_PERIOD\t2022 \t2023 \r\nA,AT\t1.0 \t: \r\nA,BE\t2.0 \t3.0 \r\n',
        { since_period: '2022', until_period: '2023' },
      );
      expect(result.structuredContent).toMatchObject({ absentCellCount: 1, rowCount: 4 });
      expect(noticeOf(result)).toContain(
        '1 of the 4 downloaded rows (absentCellCount) is a period its series lacks, not an observation: an unflagged ":" cell, obs_value null with no flag, status or text.',
      );
    });

    it('leaves out the padding of a mixed-frequency slice, and says what it is', async () => {
      const result = await download(MIXED, {
        dataset_code: 'DS-045409',
        since_period: '2023-06',
        until_period: '2024',
      });
      expect(result.structuredContent).toMatchObject({
        absentCellCount: 0,
        rowCount: 40,
        missingCount: 20,
      });
      expect(text(result)).toContain('**Absent cells:** 0');
      expect(noticeOf(result)).toContain(MIXED_SENTENCE);
      expect(text(result)).toContain(MIXED_SENTENCE);
      expect(noticeOf(result)).not.toContain('(absentCellCount) are periods');
    });

    it('counts nothing and adds no sentence for flagged ":" cells, which are observations', async () => {
      // Each edge of the range holds only flagged ":" cells, which still set the bounds (#93).
      const result = await download(
        'freq,geo\\TIME_PERIOD\t2021 \t2022 \t2023 \r\nA,IE\t: @C\t1.0 \t: u\r\nA,BG\t: m\t94.4 p\t: @C\r\n',
        { since_period: '2021', until_period: '2023' },
      );
      expect(result.structuredContent).toMatchObject({
        absentCellCount: 0,
        missingCount: 4,
        periodRange: { start: '2021', end: '2023' },
      });
      expect(text(result)).toContain('**Period:** 2021 – 2023');
      expect(noticeOf(result)).not.toContain('unflagged');
    });

    it('counts the whole download whatever preview_limit returns inline', async () => {
      const result = await download(NAMA_DE_FR, { preview_limit: 1 });
      expect(result.structuredContent).toMatchObject({ absentCellCount: 16, rowCount: 42 });
      expect((result.structuredContent as { observations: unknown[] }).observations).toHaveLength(
        1,
      );
      expect(noticeOf(result)).toContain(
        `${ABSENT_16_OF_42} preview_limit=1 returns the first 1 of 42 downloaded rows inline; it does not reduce the download.`,
      );
    });

    it('counts the rows a budget-cut transfer emitted', async () => {
      // France opens the span in 1975, so Germany's bare years are lacked ones; the cut
      // Italian line's bare cells would add 21 more.
      const [header, deLine, frLine] = NAMA_DE_FR.split('\n');
      const emitted = `${header}\n${frLine}\n${deLine}\n`;
      vi.spyOn(serverConfig, 'getServerConfig').mockReturnValue({
        ...serverConfig.getServerConfig(),
        bulkMaxBytes: emitted.length + 10,
      });
      try {
        const result = await download(`${emitted}A,CP_MEUR,B1GQ,IT${'\t: '.repeat(21)}\n`);
        expect(result.structuredContent).toMatchObject({
          budgetExceeded: true,
          absentCellCount: 16,
          rowCount: 42,
          missingCount: 16,
          periodRange: { start: '1975', end: '1995' },
        });
        expect(noticeOf(result)).toContain(
          '16 of the 42 downloaded rows (absentCellCount) are periods their series lacks',
        );
      } finally {
        vi.restoreAllMocks();
      }
    });

    it('stages the rows it counts, unchanged', async () => {
      const { canvas, teardown } = withRealCanvas();
      try {
        setCanvas(canvas);
        const result = await download(NAMA_DE_FR, { preview_limit: 42 });
        const { canvasId, tableName } = result.structuredContent as {
          canvasId: string;
          tableName: string;
        };
        expect(result.structuredContent).toMatchObject({ absentCellCount: 16, stagedRowCount: 42 });
        expect(noticeOf(result)).toContain(
          `${ABSENT_16_OF_42} All 42 downloaded rows are staged as table \`${tableName}\` on canvas \`${canvasId}\`.`,
        );
        const instance = await canvas.acquire(canvasId, createMockContext({ tenantId: 'default' }));
        const staged = await instance.query(
          `SELECT count(*) FILTER (WHERE obs_value IS NULL) AS nulls, count(*) AS n FROM ${tableName}`,
        );
        expect(staged.rows).toEqual([{ nulls: '16', n: '42' }]);
      } finally {
        await teardown();
      }
    });
  });

  describe('periodRange from the rows carrying an observation (#93)', () => {
    it('starts where the series’ first observation is, not at its first unflagged ":"', async () => {
      // Germany's bare 1975–1990 precede its first observation; its bare 1992 is a year it lacks.
      const result = await download(NAMA_DE.replace('1655317.2 ', ': '), { filters: {} });
      expect(result.structuredContent).toMatchObject({
        rowCount: 21,
        missingCount: 17,
        absentCellCount: 1,
        periodRange: { start: '1991', end: '1995' },
      });
      expect(text(result)).toContain('**Period:** 1991 – 1995');
    });

    it('omits both bounds for a one-day download whose only cell is an unflagged ":", keeping its row', async () => {
      const result = await download(WEDNESDAY_UNFLAGGED, {
        dataset_code: 'ert_bil_eur_d',
        since_period: '2022-06-15',
        until_period: '2022-06-15',
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        rowCount: 1,
        missingCount: 1,
        absentCellCount: 0,
        totalCount: 1,
        observations: [{ time: '2022-06-15', obs_value: null, obs_flag: null }],
      });
      expect((result.structuredContent as { periodRange: object }).periodRange).toEqual({});
      expect(text(result)).toContain('**Period:** none — no row carries an observation');
      expect(text(result)).toContain('time=2022-06-15');
      expect(noticeOf(result)).toContain(
        'No downloaded row carries an observation: the row is an unflagged ":" cell (obs_value null with no flag, status or text), so periodRange has no bound.',
      );
    });
  });

  describe('the descriptions', () => {
    const output = eurostatDownloadDataset.output.shape;
    const enrichment = eurostatDownloadDataset.enrichment;

    it('define what an unflagged ":" row is on absentCellCount, and name it from every other count', () => {
      const absent = output.absentCellCount.description ?? '';
      expect(absent).toContain(
        'An unflagged ":" row (obs_value null with no flag, status or text) is not an observation: it is a period its series lacks, or a period of a frequency the series has no observation of.',
      );
      expect(absent).toContain('a frequency the same series carries');
      expect(absent).toContain('A flagged ":" or a text value is an observation.');
      for (const description of [
        eurostatDownloadDataset.description,
        output.rowCount.description,
        output.missingCount.description,
        enrichment?.totalCount.description,
        enrichment?.notice.description,
      ]) {
        expect(description).toContain('absentCellCount');
        expect(description).not.toContain('has no observation of');
      }
    });

    it('count rows, not observations, wherever they count what the download holds', () => {
      expect(eurostatDownloadDataset.description).toContain(
        'It is expanded into one row per non-blank TSV cell; absentCellCount says which rows are not observations.',
      );
      expect(eurostatDownloadDataset.description).not.toContain('one row per observation');
      expect(output.observations.description).toBe(
        'The first preview_limit rows of the download, in the order Eurostat streamed them. A prefix of the staged table, not a sample.',
      );
      expect(output.observations.element.description).toMatch(/^One downloaded row: one column/);
    });

    it('say when periodRange omits its bounds', () => {
      for (const bound of ['start', 'end'] as const) {
        expect(output.periodRange.shape[bound].description).toContain(
          'Omitted, with the other bound, when no row carries an observation.',
        );
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Filter values and periods with no observation (#96, #97). The bulk service settles
// emptyValues, the spans and absentCellCount; these tests cover what the tool makes of
// them on both surfaces, and that it agrees with eurostat_query_dataset on recorded pairs.
// ---------------------------------------------------------------------------

describe('eurostatDownloadDataset — values and periods with no observation (#96, #97)', () => {
  const fixture = (name: string) =>
    readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
  const NAMA_DE = fixture('nama-10-gdp-de-fr-1975-to-1995.tsv').split('\n').slice(0, 2).join('\n');
  const COMEXT_FILTERS = {
    partner: ['US'],
    product: ['2204'],
    flow: ['2'],
    indicators: ['VALUE_IN_EUROS'],
  };
  const COMEXT_DIMENSIONS = ['freq', 'reporter', 'partner', 'product', 'flow', 'indicators'];

  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn(unmockedFetch);
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(getEurostatBulkService).mockReturnValue(
      new EurostatBulkService({} as never, {} as never),
    );
    setCanvas(undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Download `body` through the real bulk service; a filtered call reads `dimensions` first. */
  const download = (
    body: string,
    input: Record<string, unknown>,
    dimensions: string[] = ['freq', 'unit', 'geo'],
  ) => {
    mockDimensionOrder(dimensions);
    fetchMock.mockImplementationOnce(async () => new Response(body, { status: 200 }));
    return runToolContract(eurostatDownloadDataset, { dataset_code: 'nama_10r_2gdp', ...input });
  };
  const text = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content.map((block) => block.text ?? '').join('\n');
  const noticeOf = (result: { structuredContent?: unknown }) =>
    (result.structuredContent as { notice?: string }).notice ?? '';

  const LEAVES_THEM_OUT =
    "absentCellCount leaves them out: it counts only periods from a frequency's first to its latest period with an observation.";
  const SOME_PERIODS_SENTENCE =
    'A value can still carry data in other periods or beside other filter values.';

  describe('rows at periods outside every span with an observation (#97)', () => {
    it('counts the months the Comext host pads a monthly slice with (issue step 2)', async () => {
      const result = await download(
        fixture('comext/ds-045409-m-de-fr-it-es-us-2204-since-2026-01.tsv'),
        {
          dataset_code: 'DS-045409',
          filters: { freq: ['M'], reporter: ['DE', 'FR', 'IT', 'ES'], ...COMEXT_FILTERS },
          since_period: '2026-01',
        },
        COMEXT_DIMENSIONS,
      );
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        absentCellCount: 0,
        rowCount: 48,
        missingCount: 16,
        totalCount: 48,
        periodRange: { start: '2026-01', end: '2026-08' },
      });
      const padded = `16 of the 48 downloaded rows are unflagged ":" cells in periods no downloaded row has an observation in: 2026-09 – 2026-12, after the latest period with one (2026-08). ${LEAVES_THEM_OUT}`;
      expect(noticeOf(result)).toContain(padded);
      expect(text(result)).toContain(padded);
      expect(text(result)).toContain('**Absent cells:** 0');
      expect(noticeOf(result)).not.toContain('(absentCellCount)');
      expect(result.structuredContent).not.toHaveProperty('emptyValues');
    });

    it('counts the years before a lone series starts (nama_10_gdp DE, 1975–1995)', async () => {
      const result = await download(NAMA_DE, {
        dataset_code: 'nama_10_gdp',
        since_period: '1975',
        until_period: '1995',
      });
      expect(result.structuredContent).toMatchObject({
        absentCellCount: 0,
        rowCount: 21,
        missingCount: 16,
      });
      expect(noticeOf(result)).toContain(
        `16 of the 21 downloaded rows are unflagged ":" cells in periods no downloaded row has an observation in: 1975 – 1990, before the first period with one (1991). ${LEAVES_THEM_OUT}`,
      );
    });

    it('names each frequency of a mixed slice, finest first, beside the mixed-frequency sentence', async () => {
      const result = await download(
        fixture('comext/ds-045409-de-fr-us-2204-since-2025-01.tsv'),
        {
          dataset_code: 'DS-045409',
          filters: { reporter: ['DE', 'FR'], ...COMEXT_FILTERS },
          since_period: '2025-01',
        },
        COMEXT_DIMENSIONS,
      );
      expect(result.structuredContent).toMatchObject({
        absentCellCount: 0,
        rowCount: 104,
        missingCount: 62,
      });
      const notice = noticeOf(result);
      expect(notice).toContain(
        `20 of the 104 downloaded rows are unflagged ":" cells in periods no downloaded row has an observation in: 2026-09 – 2026-12, after the latest period with one (2026-08); 2026, after the latest period with one (2025). ${LEAVES_THEM_OUT}`,
      );
      expect(notice).toContain('Frequencies are mixed in this slice');
    });

    it('names a single row and period in the singular', async () => {
      const result = await download(
        'freq,geo\\TIME_PERIOD\t2022 \t2023 \r\nA,AT\t1.0 \t: \r\n',
        { dataset_code: 'nama_10_gdp' },
        ['freq', 'geo'],
      );
      expect(result.structuredContent).toMatchObject({ absentCellCount: 0, rowCount: 2 });
      expect(noticeOf(result)).toContain(
        `1 of the 2 downloaded rows is an unflagged ":" cell in a period no downloaded row has an observation in: 2023, after the latest period with one (2022). ${LEAVES_THEM_OUT}`,
      );
    });

    it('adds no sentence when no row carries an observation, which another sentence says', async () => {
      const result = await download(
        'freq,geo\\TIME_PERIOD\t2022 \t2023 \r\nA,AT\t: \t: \r\n',
        { dataset_code: 'nama_10_gdp' },
        ['freq', 'geo'],
      );
      expect(result.structuredContent).toMatchObject({ rowCount: 2, absentCellCount: 0 });
      expect(noticeOf(result)).toContain('No downloaded row carries an observation');
      expect(noticeOf(result)).not.toContain('no downloaded row has an observation in');
    });

    it('fires beside the absent-cell and emptyValues sentences, in that order, in one notice', async () => {
      // 2019 has no observation anywhere; DE11 lacks 2021, inside the span NO02 opens; CH01 has no line.
      const result = await download(
        'freq,unit,geo\\TIME_PERIOD\t2019 \t2020 \t2021 \t2022 \r\nA,X,DE11\t: \t1 \t: \t2 \r\nA,X,NO02\t: \t3 \t4 \t5 \r\n',
        { filters: { unit: ['X'], geo: ['DE11', 'NO02', 'CH01'] } },
      );
      expect(result.structuredContent).toMatchObject({
        rowCount: 8,
        missingCount: 3,
        absentCellCount: 1,
        emptyValues: { geo: ['CH01'] },
        periodRange: { start: '2020', end: '2022' },
      });
      expect(noticeOf(result)).toBe(
        `2 of the 8 downloaded rows are unflagged ":" cells in a period no downloaded row has an observation in: 2019, before the first period with one (2020). ${LEAVES_THEM_OUT} 1 of the 8 downloaded rows (absentCellCount) is a period its series lacks, not an observation: an unflagged ":" cell, obs_value null with no flag, status or text. 1 value the download selects exists in the dataset but has no observation in this download: geo=[CH01]. ${SOME_PERIODS_SENTENCE} This deployment runs without a dataframe canvas, so nothing was staged; all 8 downloaded rows are returned inline.`,
      );
      expect(text(result)).toContain(noticeOf(result));
    });
  });

  describe('emptyValues (#96)', () => {
    it('names the regions with no observation since 2024 on both surfaces (issue step 2)', async () => {
      const result = await download(fixture('nama-10r-2gdp-de11-no02-ch01-since-2024.tsv'), {
        filters: { unit: ['PPS_HAB_EU27_2020'], geo: ['DE11', 'NO02', 'CH01'] },
        since_period: '2024',
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        rowCount: 1,
        absentCellCount: 0,
        emptyValues: { geo: ['NO02', 'CH01'] },
      });
      expect(eurostatDownloadDataset.output.parse(result.structuredContent)).toMatchObject({
        emptyValues: { geo: ['NO02', 'CH01'] },
      });
      expect(noticeOf(result)).toContain(
        `2 values the download selects exist in the dataset but have no observation in this download: geo=[NO02, CH01]. ${SOME_PERIODS_SENTENCE}`,
      );
      expect(text(result)).toContain(
        '**Values with no observation:** geo=[NO02, CH01] — in the dataset but with no value, flag, status or text in this download',
      );
    });

    it('omits the field, its sentence and its line when every filter value has an observation', async () => {
      const result = await download(fixture('nama-10r-2gdp-de11-no02-ch01-since-2020.tsv'), {
        filters: { unit: ['PPS_HAB_EU27_2020'], geo: ['DE11', 'NO02'] },
        since_period: '2020',
      });
      expect(result.structuredContent).toMatchObject({ rowCount: 10, absentCellCount: 3 });
      expect(result.structuredContent).not.toHaveProperty('emptyValues');
      expect(noticeOf(result)).not.toContain('the download selects');
      expect(text(result)).not.toContain('**Values with no observation:**');
    });

    /** One observed line, U0 by G0, against filters naming `units` and `geos` values. */
    const overCap = (units: number, geos: number) => {
      const codes = (prefix: string, n: number) =>
        Array.from({ length: n }, (_, i) => `${prefix}${i}`);
      return download('freq,unit,geo\\TIME_PERIOD\t2024 \r\nA,U0,G0\t1 \r\n', {
        filters: { unit: codes('U', units), geo: codes('G', geos) },
      });
    };

    it('names 24 values in the notice and counts the rest, keeping every one in the field and the line', async () => {
      const result = await overCap(10, 20);
      const unit = Array.from({ length: 9 }, (_, i) => `U${i + 1}`);
      const geo = Array.from({ length: 19 }, (_, i) => `G${i + 1}`);
      expect(result.structuredContent).toMatchObject({ emptyValues: { unit, geo } });
      expect(noticeOf(result)).toContain(
        `28 values the download selects exist in the dataset but have no observation in this download: unit=[${unit.join(', ')}]; geo=[${geo.slice(0, 15).join(', ')}] (4 more omitted; emptyValues lists all 28). ${SOME_PERIODS_SENTENCE}`,
      );
      expect(text(result)).toContain(
        `**Values with no observation:** unit=[${unit.join(', ')}]; geo=[${geo.join(', ')}]`,
      );
    });

    it('names all 24 with no omitted count when exactly 24 have no observation', async () => {
      const result = await overCap(1, 25);
      expect(noticeOf(result)).toContain(
        `24 values the download selects exist in the dataset but have no observation in this download: geo=[${Array.from({ length: 24 }, (_, i) => `G${i + 1}`).join(', ')}]. ${SOME_PERIODS_SENTENCE}`,
      );
      expect(noticeOf(result)).not.toContain('more omitted');
    });
  });

  describe('caller and upstream strings in content[]', () => {
    const odd: BulkRow = {
      geo: '**DE**',
      'a**b**': 'x](y)',
      time: '2024',
      obs_value: 1,
      obs_flag: null,
    };
    const base = {
      datasetCode: 'nama_10_gdp',
      dimensionsUsed: ['geo', 'a**b**'],
      rowCount: 2,
      missingCount: 0,
      absentCellCount: 0,
      periodRange: { start: '2024', end: '2024' },
      bytesRead: 80,
      compressed: false,
      budgetExceeded: false,
      observations: [odd],
      emptyValues: { geo: ['[FR](z)'] },
    };

    it('escapes dimension names, row values and empty values in format()', () => {
      const rendered = renderedText(base);
      expect(rendered).toContain('**Dimensions:** geo, a\\*\\*b\\*\\*');
      expect(rendered).toContain('geo=\\*\\*DE\\*\\* | a\\*\\*b\\*\\*=x\\](y) | time=2024');
      expect(rendered).toContain('**Values with no observation:** geo=[\\[FR\\](z)]');
      expect(rendered).not.toContain('geo=**DE**');
    });

    it('escapes a hoisted cell', () => {
      const rendered = renderedText({ ...base, observations: [odd, { ...odd, obs_value: 2 }] });
      expect(rendered).toContain(
        '**Same in all 2 rows shown:** geo=\\*\\*DE\\*\\* | a\\*\\*b\\*\\*=x\\](y) | time=2024',
      );
    });

    it('renders plain codes byte for byte', () => {
      const rendered = renderedText({
        ...base,
        dimensionsUsed: ['unit', 'geo'],
        observations: [{ unit: 'PPS_HAB_EU27_2020', geo: 'DE11', time: '2024', obs_value: 153.5 }],
        emptyValues: { geo: ['NO02', 'CH01'] },
      });
      expect(rendered).toContain('**Dimensions:** unit, geo');
      expect(rendered).toContain('unit=PPS_HAB_EU27_2020 | geo=DE11 | time=2024 | obs_value=153.5');
      expect(rendered).toContain('**Values with no observation:** geo=[NO02, CH01]');
    });

    it('escapes filter keys, values and the URL in the request trailer', () => {
      const render = eurostatDownloadDataset.enrichmentTrailer?.appliedQuery?.render;
      const rendered = render?.({
        filters: { 'g*o': ['**DE**', 'a](b)'], unit: ['CP_MEUR'] },
        url: 'https://example.invalid/x/*DE*?format=TSV',
      } as never);
      expect(rendered).toContain('- **Filters:** g\\*o=[\\*\\*DE\\*\\*, a\\](b)]; unit=[CP_MEUR]');
      expect(rendered).toContain('- **URL:** https://example.invalid/x/\\*DE\\*?format=TSV');
    });

    it('escapes an empty value in the notice', async () => {
      const result = await download('freq,unit,geo\\TIME_PERIOD\t2024 \r\nA,X,DE\t1 \r\n', {
        filters: { unit: ['X'], geo: ['DE', '**FR**'] },
      });
      expect(result.structuredContent).toMatchObject({ emptyValues: { geo: ['**FR**'] } });
      expect(noticeOf(result)).toContain('geo=[\\*\\*FR\\*\\*]');
    });

    it('escapes the dataset code in the byte-budget sentence', async () => {
      mockDownload(stubDownload(makeRows(2), { budgetExceeded: 'bytes' }));
      const result = await runToolContract(eurostatDownloadDataset, { dataset_code: 'a**b**' });
      expect(noticeOf(result)).toContain(
        'rows are the start of "a\\*\\*b\\*\\*" and not all of it',
      );
    });
  });

  /**
   * The query and the download of one slice, each through its tool on the recorded reply to
   * its request: the Statistics API JSON-stat and the SDMX TSV. `padded` is the rows the
   * download notice counts outside the spans, for a slice of one frequency.
   */
  describe('agrees with eurostat_query_dataset on the same slice (#96, #97)', () => {
    const PAIRS = [
      {
        name: 'nama-10-gdp-de-fr-1975-to-1995',
        input: {
          dataset_code: 'nama_10_gdp',
          filters: { unit: ['CP_MEUR'], na_item: ['B1GQ'], geo: ['DE', 'FR'] },
          since_period: '1975',
          until_period: '1995',
        },
        dimensions: ['freq', 'unit', 'na_item', 'geo'],
        absentCellCount: 16,
        emptyValues: undefined,
        padded: 0,
      },
      {
        name: 'nama-10r-2gdp-de11-no02-ch01-since-2020',
        input: {
          dataset_code: 'nama_10r_2gdp',
          filters: { unit: ['PPS_HAB_EU27_2020'], geo: ['DE11', 'NO02', 'CH01'] },
          since_period: '2020',
        },
        dimensions: ['freq', 'unit', 'geo'],
        absentCellCount: 3,
        emptyValues: { geo: ['CH01'] },
        padded: 0,
      },
      {
        name: 'comext/ds-045409-m-de-fr-it-es-us-2204-since-2026-01',
        input: {
          dataset_code: 'DS-045409',
          filters: { freq: ['M'], reporter: ['DE', 'FR', 'IT', 'ES'], ...COMEXT_FILTERS },
          since_period: '2026-01',
        },
        dimensions: COMEXT_DIMENSIONS,
        absentCellCount: 0,
        emptyValues: undefined,
        padded: 16,
      },
      {
        name: 'comext/ds-045409-de-fr-us-2204-since-2025-01',
        input: {
          dataset_code: 'DS-045409',
          filters: { reporter: ['DE', 'FR'], ...COMEXT_FILTERS },
          since_period: '2025-01',
        },
        dimensions: COMEXT_DIMENSIONS,
        absentCellCount: 0,
        emptyValues: undefined,
        // Two frequencies: the TSV also pads each series at the other one's periods.
        padded: undefined,
      },
    ];

    for (const pair of PAIRS) {
      it(`reports the same absentCellCount and emptyValues for ${pair.name}`, async () => {
        vi.mocked(getEurostatDataService).mockReturnValue(
          new EurostatDataService({} as never, {} as never),
        );
        fetchMock.mockImplementation(async (input: unknown) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.includes('/statistics/1.0/data/')) {
            return new Response(fixture(`${pair.name}.json`), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (url.includes('/sdmx/2.1/datastructure/')) {
            return new Response(
              sdmxDataStructureXml(pair.dimensions.map((id, i) => ({ id, position: i + 1 }))),
              { status: 200 },
            );
          }
          if (url.includes('/sdmx/2.1/data/')) {
            return new Response(fixture(`${pair.name}.tsv`), { status: 200 });
          }
          throw new Error(`Unmocked fetch: ${url}`);
        });
        const query = await runToolContract(eurostatQueryDataset, pair.input);
        const bulk = await runToolContract(eurostatDownloadDataset, pair.input);
        expect(query.isError).not.toBe(true);
        expect(bulk.isError).not.toBe(true);
        const q = query.structuredContent as {
          absentCellCount: number;
          emptyValues?: Record<string, string[]>;
          obsCount: number;
        };
        const d = bulk.structuredContent as {
          absentCellCount: number;
          emptyValues?: Record<string, string[]>;
          rowCount: number;
        };
        expect(q.absentCellCount).toBe(pair.absentCellCount);
        expect(d.absentCellCount).toBe(pair.absentCellCount);
        expect(q.emptyValues).toEqual(pair.emptyValues);
        expect(d.emptyValues).toEqual(pair.emptyValues);
        if (pair.padded !== undefined) {
          expect(d.rowCount).toBe(q.obsCount + q.absentCellCount + pair.padded);
          if (pair.padded > 0) {
            expect(noticeOf(bulk)).toContain(
              `${pair.padded} of the ${d.rowCount} downloaded rows are unflagged ":" cells`,
            );
          }
        }
      });
    }
  });

  describe('the descriptions', () => {
    const output = eurostatDownloadDataset.output.shape;
    const enrichment = eurostatDownloadDataset.enrichment;

    it('describe emptyValues and when it is omitted', () => {
      const description = output.emptyValues.description ?? '';
      expect(description).toContain('Omitted when every filter value has an observation');
      expect(description).toContain('budgetExceeded');
    });

    it('keep the periods outside a span out of absentCellCount, stated once where it is defined', () => {
      expect(output.absentCellCount.description).toContain(
        "inside that frequency's span from its first to its latest period any downloaded row has an observation in. Rows before or after the span are named in the notice instead",
      );
      for (const description of [output.rowCount.description, enrichment?.totalCount.description]) {
        expect(description).toContain('see absentCellCount');
        expect(description).not.toContain('span');
      }
    });

    it('state that a budget-cut download counts absent cells over its prefix', () => {
      expect(output.absentCellCount.description).toContain(
        'a budget-cut download counts over its prefix',
      );
    });

    it('state how filters treat lists, main geo aliases, dots and values with no observation', () => {
      const filters = eurostatDownloadDataset.input.shape.filters.description ?? '';
      expect(filters).toContain('Commas and plus signs split OR lists');
      expect(filters).toContain(
        'Main Eurostat geographic filters accept GR as EL and GB as UK in any case.',
      );
      expect(filters).toContain('Dotted values fail as invalid_dimension before any request.');
      expect(filters).toContain('emptyValues');
    });

    it('name every disclosure the notice composes', () => {
      const notice = enrichment?.notice.description ?? '';
      expect(notice).toContain('emptyValues');
      expect(notice).toContain('up to 24');
      expect(notice).toContain("before or after a frequency's span");
    });
  });
});

// ---------------------------------------------------------------------------
// Discontinued dataset replacement notices and lastUpdated (#126)
// ---------------------------------------------------------------------------

describe('eurostatDownloadDataset — lastUpdated and discontinued replacement notices (#126)', () => {
  const readFixture = (name: string) =>
    readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
  const geoCodelistXml = readFixture('codelist-geo-earlier-sample.xml');

  let fetchMock: ReturnType<typeof vi.fn>;
  let dataService: EurostatDataService;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    dataService = new EurostatDataService({} as never, {} as never);
    vi.mocked(getEurostatDataService).mockReturnValue(dataService);
    vi.mocked(getEurostatBulkService).mockReturnValue(
      new EurostatBulkService({} as never, {} as never),
    );
    setCanvas(undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content.map((b) => (b.type === 'text' ? (b.text ?? '') : '')).join('\n');

  it.each([
    {
      code: 'prc_hicp_manr',
      statusFile: 'status-prc-hicp-manr.xml',
      lastUpdated: '2026-02-06T23:00:00+0100',
      replacedBy: 'prc_hicp_minr',
    },
    {
      code: 'prc_hicp_fp',
      statusFile: 'status-prc-hicp-fp.xml',
      lastUpdated: '2026-02-06T23:00:00+0100',
      replacedBy: 'prc_hicp_fpd',
    },
    {
      code: 'prc_hicp_inw',
      statusFile: 'status-prc-hicp-inw.xml',
      lastUpdated: '2025-08-20T11:00:00+0200',
      replacedBy: 'prc_hicp_iw',
    },
  ])(
    'returns lastUpdated and prepends replacement notice for $code on both surfaces',
    async ({ code, statusFile, lastUpdated, replacedBy }) => {
      const tsvBody = readFixture('hicp-manr-2025-10.tsv');
      const statusXml = readFixture(statusFile);
      fetchMock.mockImplementation(async (input: unknown) => {
        const url = new URL(String(input));
        if (url.pathname.includes('/sdmx/2.1/data/')) return new Response(tsvBody, { status: 200 });
        if (
          url.pathname.includes('/sdmx/2.1/dataflow/') &&
          url.searchParams.get('references') === 'none'
        ) {
          return new Response(statusXml, { status: 200 });
        }
        if (url.pathname.includes('/sdmx/2.1/codelist/ESTAT/GEO/')) {
          return new Response(geoCodelistXml, { status: 200 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const result = await runToolContract(eurostatDownloadDataset, {
        dataset_code: code,
        since_period: '2025-10',
      });
      expect(result.isError).not.toBe(true);
      const expectedNotice = `Eurostat marks ${code} as no longer updated and replaced by ${replacedBy}.`;
      const structured = result.structuredContent as { lastUpdated?: string; notice?: string };
      expect(structured.lastUpdated).toBe(lastUpdated);
      expect(structured.notice?.startsWith(expectedNotice)).toBe(true);
      const text = textOf(result as never);
      expect(text).toContain(`**Last updated:** ${lastUpdated}`);
      expect(text).toContain(expectedNotice);
    },
  );

  it.each([
    {
      code: 'prc_hicp_minr',
      statusFile: 'status-prc-hicp-minr.xml',
      lastUpdated: '2026-12-17T11:00:00+0100',
      expectedHost: '/api/dissemination/',
    },
    {
      code: 'prc_hicp_fpd',
      statusFile: 'status-prc-hicp-fpd.xml',
      lastUpdated: '2026-12-17T11:00:00+0100',
      expectedHost: '/api/dissemination/',
    },
    {
      code: 'DS-045409',
      statusFile: 'status-ds-045409.xml',
      lastUpdated: '2026-12-16T11:00:00+0100',
      expectedHost: '/api/comext/dissemination/',
    },
  ])(
    'returns lastUpdated with no replacement notice for active dataset $code (routing to $expectedHost)',
    async ({ code, statusFile, lastUpdated, expectedHost }) => {
      const tsvBody = readFixture('hicp-manr-2025-10.tsv');
      const statusXml = readFixture(statusFile);
      fetchMock.mockImplementation(async (input: unknown) => {
        const url = new URL(String(input));
        if (url.pathname.includes('/sdmx/2.1/data/')) return new Response(tsvBody, { status: 200 });
        if (url.pathname.includes('/sdmx/2.1/dataflow/')) {
          return new Response(statusXml, { status: 200 });
        }
        if (url.pathname.includes('/sdmx/2.1/codelist/ESTAT/GEO/')) {
          return new Response(geoCodelistXml, { status: 200 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const result = await runToolContract(eurostatDownloadDataset, { dataset_code: code });
      expect(result.isError).not.toBe(true);
      const structured = result.structuredContent as { lastUpdated?: string; notice?: string };
      expect(structured.lastUpdated).toBe(lastUpdated);
      expect(structured.notice ?? '').not.toContain('no longer updated');
      expect(structured.notice ?? '').not.toContain('unverified');
      expect(textOf(result as never)).toContain(`**Last updated:** ${lastUpdated}`);
      const statusUrl = fetchMock.mock.calls
        .map(([input]) => String(input))
        .find((u) => u.includes('/sdmx/2.1/dataflow/'));
      expect(statusUrl).toContain(expectedHost);
      expect(statusUrl).toContain('references=none');
    },
  );

  it('reuses cached status from getDatasetInfo with 0 extra dataflow requests', async () => {
    const tsvBody = readFixture('hicp-manr-2025-10.tsv');
    const dataflowXml = readFixture('status-prc-hicp-manr.xml').replace(
      '</m:Structures>',
      '<s:DataStructures><s:DataStructure id="PRC_HICP_MANR"><s:DataStructureComponents><s:DimensionList><s:Dimension id="geo" position="1"/><s:TimeDimension id="TIME_PERIOD" position="2"/></s:DimensionList></s:DataStructureComponents></s:DataStructure></s:DataStructures></m:Structures>',
    );
    const constraintXml =
      '<?xml version="1.0" encoding="UTF-8"?><m:Structure xmlns:m="http://www.sdmx.org/resources/sdmxml/schemas/v2_1/message" xmlns:s="http://www.sdmx.org/resources/sdmxml/schemas/v2_1/structure" xmlns:c="http://www.sdmx.org/resources/sdmxml/schemas/v2_1/common"><m:Structures><s:Constraints><s:ContentConstraint><s:CubeRegion include="true"><c:KeyValue id="geo"><c:Value>EA</c:Value></c:KeyValue></s:CubeRegion></s:ContentConstraint></s:Constraints></m:Structures></m:Structure>';

    fetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/sdmx/2.1/dataflow/')) {
        return new Response(dataflowXml, { status: 200 });
      }
      if (url.pathname.includes('/sdmx/2.1/contentconstraint/')) {
        return new Response(constraintXml, { status: 200 });
      }
      if (url.pathname.includes('/sdmx/2.1/data/')) {
        return new Response(tsvBody, { status: 200 });
      }
      if (url.pathname.includes('/sdmx/2.1/codelist/ESTAT/GEO/')) {
        return new Response(geoCodelistXml, { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await dataService.getDatasetInfo('prc_hicp_manr', createMockContext());
    fetchMock.mockClear();

    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'prc_hicp_manr',
      since_period: '2025-10',
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      lastUpdated: '2026-02-06T23:00:00+0100',
      notice: expect.stringContaining(
        'Eurostat marks prc_hicp_manr as no longer updated and replaced by prc_hicp_minr.',
      ),
    });
    // 0 status dataflow requests ran; only the TSV data read and cold GEO codelist read ran.
    const calledUrls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(calledUrls.some((u) => u.includes('/sdmx/2.1/dataflow/'))).toBe(false);
    expect(calledUrls.some((u) => u.includes('/sdmx/2.1/data/'))).toBe(true);
  });

  it('sends 0 status requests when startDownload fails (404, 413, async_queued)', async () => {
    const fault404 =
      '<?xml version="1.0" encoding="UTF-8"?><S:Fault xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><faultcode>100</faultcode><faultstring>Not found</faultstring></S:Fault>';
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/sdmx/2.1/data/')) {
        return new Response(fault404, { status: 404 });
      }
      throw new Error(`Unexpected status read: ${url}`);
    });
    const result = await runToolContract(eurostatDownloadDataset, { dataset_code: 'missing_ds' });
    expect(result.isError).toBe(true);
    expect(
      fetchMock.mock.calls.some(([input]) => String(input).includes('/sdmx/2.1/dataflow/')),
    ).toBe(false);
  });

  it('returns rows with status-unchecked notice when status fetch fails, and aborts in-flight status on empty TSV no_results', async () => {
    const tsvBody = readFixture('hicp-manr-2025-10.tsv');
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/sdmx/2.1/data/')) return new Response(tsvBody, { status: 200 });
      if (url.pathname.includes('/sdmx/2.1/dataflow/')) {
        return new Response('Internal Server Error', { status: 500 });
      }
      if (url.pathname.includes('/sdmx/2.1/codelist/ESTAT/GEO/')) {
        return new Response(geoCodelistXml, { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const degraded = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'prc_hicp_manr',
    });
    expect(degraded.isError).not.toBe(true);
    expect(degraded.structuredContent).not.toHaveProperty('lastUpdated');
    expect((degraded.structuredContent as { notice?: string }).notice).toMatch(
      /^Could not check Eurostat dataset status for prc_hicp_manr; replacement status is unverified\./,
    );
    expect(textOf(degraded as never)).not.toContain('**Last updated:**');
    expect(textOf(degraded as never)).toContain('replacement status is unverified');

    // Empty TSV fails with no_results and aborts the concurrent status fetch in finally.
    let statusAborted = false;
    fetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/sdmx/2.1/data/')) {
        return new Response('freq,unit,coicop,geo\\TIME_PERIOD\t2025-10 \n', { status: 200 });
      }
      if (url.pathname.includes('/sdmx/2.1/dataflow/')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              statusAborted = true;
              reject(init.signal?.reason);
            },
            { once: true },
          );
        });
      }
      if (url.pathname.includes('/sdmx/2.1/codelist/ESTAT/GEO/')) {
        return new Response(geoCodelistXml, { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const empty = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'prc_hicp_manr',
    });
    expect(empty.isError).toBe(true);
    expect(statusAborted).toBe(true);
  });

  it('caps the concurrent status fetch to the remaining bulk budget and never exceeds EUROSTAT_BULK_TIMEOUT_MS', async () => {
    vi.useFakeTimers();
    vi.spyOn(serverConfig, 'getServerConfig').mockReturnValue({
      ...serverConfig.getServerConfig(),
      bulkTimeoutMs: 3_000,
    });
    const tsvBody = readFixture('hicp-manr-2025-10.tsv');
    fetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/sdmx/2.1/data/')) {
        await new Promise<void>((resolve) => setTimeout(resolve, 2_000));
        return new Response(tsvBody, { status: 200 });
      }
      if (url.pathname.includes('/sdmx/2.1/dataflow/')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      if (url.pathname.includes('/sdmx/2.1/codelist/ESTAT/GEO/')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    let settled = false;
    const pending = runToolContract(eurostatDownloadDataset, {
      dataset_code: 'prc_hicp_manr',
    }).finally(() => {
      settled = true;
    });
    // Data headers arrive at 2_000 ms; only 1_000 ms remains of the 3_000 ms bulk budget.
    await vi.advanceTimersByTimeAsync(2_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;
    expect(settled).toBe(true);
    expect(result.isError).not.toBe(true);
    expect((result.structuredContent as { notice?: string }).notice).toContain(
      'replacement status is unverified',
    );
    expect((result.structuredContent as { notice?: string }).notice).toContain(
      'Earlier NUTS region versions could not be checked for this download.',
    );
  });

  it('rethrows caller cancellation during concurrent status lookup instead of degrading', async () => {
    const controller = new AbortController();
    const tsvBody = readFixture('hicp-manr-2025-10.tsv');
    fetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/sdmx/2.1/data/')) return new Response(tsvBody, { status: 200 });
      if (url.pathname.includes('/sdmx/2.1/dataflow/')) {
        queueMicrotask(() => controller.abort());
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      }
      if (url.pathname.includes('/sdmx/2.1/codelist/ESTAT/GEO/')) {
        return new Response(geoCodelistXml, { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const ctx = createMockContext({
      errors: eurostatDownloadDataset.errors,
      signal: controller.signal,
    });
    const input = eurostatDownloadDataset.input.parse({
      dataset_code: 'prc_hicp_manr',
      since_period: '2025-10',
    });
    await expect(eurostatDownloadDataset.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
  });

  it('adds a methodology notice on both surfaces when any downloaded observation carries a d-flag (#139)', async () => {
    const tsvWithD = 'freq,geo\\TIME_PERIOD\t2020 \t2021 \t2022 \nA,ES11\t12.0 \t11.6 bd\t11.0 d\n';
    const tsvWithoutD = 'freq,geo\\TIME_PERIOD\t2020 \t2021 \nA,DE\t4.0 \t3.6 p\n';
    const statusXml = readFixture('methodology/df-lfst-r-lfu3rt-none.xml');

    fetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/sdmx/2.1/data/')) {
        return new Response(url.pathname.includes('lfst_r_lfu3rt') ? tsvWithD : tsvWithoutD, {
          status: 200,
        });
      }
      if (url.pathname.includes('/sdmx/2.1/dataflow/')) {
        return new Response(statusXml, { status: 200 });
      }
      if (url.pathname.includes('/sdmx/2.1/codelist/ESTAT/GEO/')) {
        return new Response(geoCodelistXml, { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    // Even with preview_limit: 1 (first row is unflagged 2020), the d-flag in 2021/2022 triggers the notice
    const withD = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'lfst_r_lfu3rt',
      preview_limit: 1,
    });
    expect(withD.isError).not.toBe(true);
    const expectedPointer =
      'One or more observations carry a "d" (definition differs) flag — call eurostat_get_methodology with dataset_code: "lfst_r_lfu3rt" to inspect methodology notes.';
    expect((withD.structuredContent as { notice?: string }).notice).toContain(expectedPointer);
    const rendered = withD.content.map((b) => ('text' in b ? b.text : '')).join('\n');
    expect(rendered).toContain(expectedPointer);

    // Non-d flags omit the methodology pointer
    const clean = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'nama_10_gdp',
    });
    expect(clean.isError).not.toBe(true);
    expect((clean.structuredContent as { notice?: string }).notice ?? '').not.toContain(
      'eurostat_get_methodology',
    );
  });

  it('warns about mixed UK vintages beyond the download preview on both surfaces', async () => {
    fetchMock.mockImplementation(async (input: unknown) => {
      const { pathname } = new URL(String(input));
      if (pathname.includes('/data/')) {
        return new Response('freq,geo\\TIME_PERIOD\t2014 \nA,UKM2\t1476.827 \nA,UKM7\t1476.827 ');
      }
      if (pathname.includes('/dataflow/'))
        return new Response(readFixture('status-prc-hicp-minr.xml'));
      if (pathname.includes('/codelist/ESTAT/GEO/')) {
        return new Response(
          '<s:Codelist><s:Code id="UKM2"><c:Name xml:lang="en">Eastern Scotland (NUTS 2013)</c:Name></s:Code><s:Code id="UKM7"><c:Name xml:lang="en">Eastern Scotland (NUTS 2021)</c:Name></s:Code></s:Codelist>',
        );
      }
      throw new Error(`Unexpected request for ${pathname}`);
    });
    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'rd_e_gerdreg',
      preview_limit: 1,
    });
    expect(result.structuredContent).toMatchObject({
      rowCount: 2,
      notice: expect.stringMatching(/newer regions[^.]+\(UKM2; see earlierRegions\)/),
    });
    expect(textOf(result)).toMatch(/newer regions[^.]+UKM2; see earlierRegions/);
  });

  it('detects earlierRegions and overlapping codes on demo_r_d2jan TSV via cached gzipped GEO codelist (#134)', async () => {
    const tsvBody = readFixture('demo-r-d2jan-t-total-2013-2023.tsv');
    const statusXml = readFixture('status-prc-hicp-minr.xml');
    const gzippedGeo = gzipSync(Buffer.from(geoCodelistXml, 'utf8'));
    const geoUrls: URL[] = [];

    fetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/sdmx/2.1/data/')) return new Response(tsvBody, { status: 200 });
      if (url.pathname.includes('/sdmx/2.1/dataflow/')) {
        return new Response(statusXml, { status: 200 });
      }
      if (url.pathname.includes('/sdmx/2.1/codelist/ESTAT/GEO/')) {
        geoUrls.push(url);
        return new Response(gzippedGeo, { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const first = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'demo_r_d2jan',
      preview_limit: 5,
    });
    expect(first.isError).not.toBe(true);
    expect(geoUrls).toHaveLength(1);
    expect(geoUrls[0]?.searchParams.get('compressed')).toBe('true');
    const structured = first.structuredContent as {
      earlierRegions?: Array<{ codes: string[]; version: string }>;
      notice?: string;
    };
    expect(structured.earlierRegions?.map((g) => g.version)).toEqual([
      'NUTS 2016',
      'NUTS 2021',
      'statistical region 2016',
    ]);
    expect(structured.notice).toContain(
      'HR04, NL31, NL33, NO01, NO03, NO04, NO05, PT16, PT17, PT18',
    );
    const overlapSentence = structured.notice?.match(
      /Earlier NUTS or statistical region codes[^.]+\./,
    )?.[0];
    expect(overlapSentence).toContain('HR04, NL31, NL33, NO01, NO03, NO04, NO05, PT16, PT17, PT18');
    expect(overlapSentence).not.toContain('UKC1');
    const rendered = textOf(first as never);
    expect(rendered).toContain('**Earlier region versions:**');
    expect(rendered).toContain('NUTS 2016: HR04');
    expect(rendered).toContain('UKC1');

    // Repeat reuses cached GEO version map with 0 extra codelist requests
    const second = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'demo_r_d2jan',
      preview_limit: 5,
    });
    expect(second.isError).not.toBe(true);
    expect(geoUrls).toHaveLength(1);
  });

  it('skips GEO codelist fetch on non-geo datasets and failed downloads, ignores unflagged ":" rows, and degrades uncached on GEO failure (#134)', async () => {
    const statusXml = readFixture('status-prc-hicp-minr.xml');
    let geoCalls = 0;

    // 1. Non-geo dataset (urb_cpop1 with cities) sends 0 GEO fetches
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/sdmx/2.1/data/')) {
        return new Response('freq,cities\\TIME_PERIOD\t2023 \nA,DE1001V\t100 \n', { status: 200 });
      }
      if (url.pathname.includes('/sdmx/2.1/dataflow/')) {
        return new Response(statusXml, { status: 200 });
      }
      if (url.pathname.includes('/sdmx/2.1/codelist/ESTAT/GEO/')) {
        geoCalls++;
        return new Response(geoCodelistXml, { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const noGeo = await runToolContract(eurostatDownloadDataset, { dataset_code: 'urb_cpop1' });
    expect(noGeo.isError).not.toBe(true);
    expect(noGeo.structuredContent).not.toHaveProperty('earlierRegions');
    expect((noGeo.structuredContent as { notice?: string }).notice ?? '').not.toContain(
      'Earlier NUTS region versions',
    );
    expect(geoCalls).toBe(0);

    // 2. Failed GEO fetch degrades with unchecked notice, omits earlierRegions, and is NOT cached
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/sdmx/2.1/data/')) {
        return new Response('freq,geo\\TIME_PERIOD\t2023 \nA,NL11\t10 \nA,NL31\t20 \n', {
          status: 200,
        });
      }
      if (url.pathname.includes('/sdmx/2.1/dataflow/')) {
        return new Response(statusXml, { status: 200 });
      }
      if (url.pathname.includes('/sdmx/2.1/codelist/ESTAT/GEO/')) {
        geoCalls++;
        return geoCalls === 1
          ? new Response('Service Unavailable', { status: 503 })
          : new Response(geoCodelistXml, { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const failedGeo = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'demo_r_d2jan',
    });
    expect(failedGeo.isError).not.toBe(true);
    expect(failedGeo.structuredContent).not.toHaveProperty('earlierRegions');
    expect((failedGeo.structuredContent as { notice?: string }).notice).toContain(
      'Earlier NUTS region versions could not be checked for this download.',
    );
    expect(textOf(failedGeo as never)).toContain(
      'Earlier NUTS region versions could not be checked for this download.',
    );

    // Second call retries GEO fetch and succeeds
    const recoveredGeo = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'demo_r_d2jan',
    });
    expect(recoveredGeo.isError).not.toBe(true);
    expect((recoveredGeo.structuredContent as { earlierRegions?: unknown }).earlierRegions).toEqual(
      [{ version: 'NUTS 2021', codes: ['NL31'] }],
    );
    expect((recoveredGeo.structuredContent as { notice?: string }).notice).toContain('NL31');
    expect(geoCalls).toBe(2);

    // 3. Unflagged ":" rows for NL31 are ignored; UK-only with UKX/UKXX/UKXXX does not fire overlap notice
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/sdmx/2.1/data/')) {
        return new Response(
          [
            'freq,geo\\TIME_PERIOD\t2019 ',
            'A,NL31\t: ',
            'A,UKC1\t10 ',
            'A,UKX\t1 ',
            'A,UKXX\t2 ',
            'A,UKXXX\t3 ',
          ].join('\n'),
          { status: 200 },
        );
      }
      if (url.pathname.includes('/sdmx/2.1/dataflow/')) {
        return new Response(statusXml, { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    const ukOnly = await runToolContract(eurostatDownloadDataset, { dataset_code: 'pat_ep_ripc' });
    expect(ukOnly.isError).not.toBe(true);
    expect((ukOnly.structuredContent as { earlierRegions?: unknown }).earlierRegions).toEqual([
      { version: 'NUTS 2021', codes: ['UKC1'] },
    ]);
    expect((ukOnly.structuredContent as { notice?: string }).notice ?? '').not.toContain(
      'Earlier NUTS or statistical region codes',
    );
    // Warm GEO cache: still 0 additional GEO fetches
    expect(geoCalls).toBe(2);
  });
});
