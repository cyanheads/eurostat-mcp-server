/**
 * @fileoverview Unit tests for EurostatCatalogueService pure logic (TOC parsing, search, browse).
 * @module tests/services/eurostat-catalogue-service.test
 */

import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDimensionValueIndex,
  type DimensionValueIndex,
} from '@/services/eurostat-catalogue/dimension-value-index.js';
import {
  EurostatCatalogueService,
  getEurostatCatalogueService,
  initEurostatCatalogueService,
  MAX_UNMATCHED_WORD_CHECKS,
  MAX_VALUE_SEARCH_WORDS,
  searchTierOf,
} from '@/services/eurostat-catalogue/eurostat-catalogue-service.js';
import { parseSdmxDataflowList } from '@/services/eurostat-data/sdmx-metadata.js';
import { comextFixture } from '../helpers/comext-fixtures.js';

/** Minimal mock AppConfig and StorageService — the service ignores both */
const mockConfig = {} as never;
const mockStorage = {} as never;

/** Build a minimal TSV line for parseToc. Tab-separated, double-quoted. */
function tocLine(
  title: string,
  code: string,
  type: 'folder' | 'dataset' | 'table',
  lastUpdated = '',
  dataStart = '',
  dataEnd = '',
  obsCount?: number,
): string {
  const cols = [
    `"${title}"`,
    `"${code}"`,
    `"${type}"`,
    lastUpdated ? `"${lastUpdated}"` : '""',
    '""', // last structure change — not used
    dataStart ? `"${dataStart}"` : '""',
    dataEnd ? `"${dataEnd}"` : '""',
  ];
  if (obsCount !== undefined) cols.push(String(obsCount));
  return cols.join('\t');
}

/**
 * Build a minimal valid TSV with a header row followed by user-supplied entries.
 * The header row (code=code) is skipped during parsing.
 */
function buildTsv(entries: string[]): string {
  const header =
    '"title"\t"code"\t"type"\t"last update of data"\t"last table structure change"\t"data start"\t"data end"\t"values"';
  return [header, ...entries].join('\n');
}

/**
 * Parse TSV entries into the in-memory cache shape the service holds.
 *
 * Both the parse and the code index come from the service's own methods — a hand-rolled
 * index here would be a second implementation of the tie-break rule, and the seeded cache
 * would stop reflecting what a real TOC load produces.
 */
function makeCache(svc: EurostatCatalogueService, entries: string[], loadedAt = new Date()) {
  // Access private methods via any cast — this is a unit test reaching into pure logic
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const parsed = (svc as any).parseToc(buildTsv(entries));
  return {
    entries: parsed,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    codeIndex: (svc as any).buildCodeIndex(parsed),
    loadedAt,
  };
}

/** Simulate a loaded service by seeding the cache directly, bypassing any fetch. */
async function makeLoadedService(entries: string[]): Promise<EurostatCatalogueService> {
  const svc = new EurostatCatalogueService(mockConfig, mockStorage);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (svc as any).cache = makeCache(svc, entries);
  return svc;
}

/** Age the seeded cache so the next catalogue call sees it as expired (TTL default 12h). */
function expireCache(svc: EurostatCatalogueService): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (svc as any).cache.loadedAt = new Date(Date.now() - 13 * 60 * 60 * 1000);
}

// ---------------------------------------------------------------------------
// TOC parsing
// ---------------------------------------------------------------------------

describe('EurostatCatalogueService — parseToc', () => {
  it('skips the header row', async () => {
    const svc = await makeLoadedService([]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries = (svc as any).cache.entries;
    expect(entries).toHaveLength(0);
  });

  it('parses a root folder entry', async () => {
    const svc = await makeLoadedService([tocLine('Economy', 'econ', 'folder')]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries = (svc as any).cache.entries;
    expect(entries).toHaveLength(1);
    expect(entries[0].code).toBe('econ');
    expect(entries[0].type).toBe('folder');
    expect(entries[0].depth).toBe(0);
    expect(entries[0].parentIndex).toBe(-1);
  });

  it('infers depth from leading spaces (4 spaces = depth 1)', async () => {
    const child = tocLine('    National accounts', 'nama', 'folder');
    const svc = await makeLoadedService([tocLine('Economy', 'econ', 'folder'), child]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries = (svc as any).cache.entries;
    expect(entries[1].depth).toBe(1);
    expect(entries[1].label).toBe('National accounts');
    expect(entries[1].parentIndex).toBe(0);
  });

  it('parses dataset with obsCount', async () => {
    const svc = await makeLoadedService([
      tocLine('GDP dataset', 'nama_10_gdp', 'dataset', '01.05.2026', '1975', '2024', 1_100_000),
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries = (svc as any).cache.entries;
    expect(entries[0].obsCount).toBe(1_100_000);
    expect(entries[0].dataStart).toBe('1975');
    expect(entries[0].dataEnd).toBe('2024');
    expect(entries[0].lastUpdated).toBe('01.05.2026');
  });

  it('omits obsCount when column is empty', async () => {
    const svc = await makeLoadedService([
      tocLine('GDP dataset', 'nama_10_gdp', 'dataset', '', '', ''),
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries = (svc as any).cache.entries;
    expect(entries[0].obsCount).toBeUndefined();
  });

  it('skips blank lines', async () => {
    const tsv = buildTsv([
      tocLine('Economy', 'econ', 'folder'),
      '',
      '   ',
      tocLine('Population', 'pop', 'folder'),
    ]);
    const svc = new EurostatCatalogueService(mockConfig, mockStorage);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries = (svc as any).parseToc(tsv);
    expect(entries).toHaveLength(2);
  });

  it('skips lines with fewer than 7 columns', async () => {
    const short = '"truncated"\t"xyz"';
    const tsv = buildTsv([short, tocLine('Economy', 'econ', 'folder')]);
    const svc = new EurostatCatalogueService(mockConfig, mockStorage);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries = (svc as any).parseToc(tsv);
    expect(entries).toHaveLength(1);
    expect(entries[0].code).toBe('econ');
  });

  it('handles table type correctly', async () => {
    const svc = await makeLoadedService([
      tocLine('Trade table', 'trade_t', 'table', '', '2000', '2024', 50000),
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries = (svc as any).cache.entries;
    expect(entries[0].type).toBe('table');
  });

  it('deep nesting: depth-2 child resolves correct parent', async () => {
    const svc = await makeLoadedService([
      tocLine('Root', 'root', 'folder'),
      tocLine('    Level1', 'l1', 'folder'),
      tocLine('        Level2', 'l2', 'dataset'),
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries = (svc as any).cache.entries;
    expect(entries[2].depth).toBe(2);
    expect(entries[2].parentIndex).toBe(1); // l2's parent is l1
  });

  it("reads a last-update column holding the TOC's single space as no date (#111)", async () => {
    const svc = await makeLoadedService([
      tocLine('Economy', 'econ', 'folder', ' '),
      tocLine('    GDP', 'nama_10_gdp', 'dataset', '14.10.2026'),
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const [folder, dataset] = (svc as any).cache.entries;
    expect(folder).not.toHaveProperty('lastUpdated');
    expect(dataset.lastUpdated).toBe('14.10.2026');
  });

  it('dates every dataset and table of the recorded TOC and no folder (#111)', () => {
    const excerpt = readFileSync(
      new URL('../fixtures/toc-2026-10-14-excerpt.tsv', import.meta.url),
      'utf8',
    );
    // The recording carries the live folder row: a single space in every empty column.
    expect(excerpt).toContain('"data"\t"folder"\t" "\t" "\t" "\t" "');
    const svc = new EurostatCatalogueService(mockConfig, mockStorage);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const entries: Array<{ lastUpdated?: string; type: string }> = (svc as any).parseToc(excerpt);
    const folders = entries.filter((e) => e.type === 'folder');
    const leaves = entries.filter((e) => e.type !== 'folder');
    expect([folders.length, leaves.length]).toEqual([97, 50]);
    expect(folders.filter((e) => 'lastUpdated' in e)).toEqual([]);
    expect(leaves.every((e) => /^\d{2}\.\d{2}\.\d{4}$/.test(e.lastUpdated ?? ''))).toBe(true);
  });
});

describe('accent normalization in catalogue search', () => {
  const catalogue = () =>
    makeLoadedService([
      tocLine('Database by themes', 'data', 'folder'),
      tocLine('    Economy', 'econ', 'folder'),
      tocLine('        Prices', 'prc', 'folder'),
      tocLine('            Core inflation differential vis-à-vis EA', 'tipscp10', 'table'),
      tocLine('            Straße', 'street', 'dataset'),
    ]);

  it('keeps punctuation and does not equate ß with ss (characterization)', async () => {
    const svc = await catalogue();
    const ctx = createMockContext();
    expect((await svc.search('inflation vis-à-vis', 20, undefined, ctx)).datasets[0]?.code).toBe(
      'tipscp10',
    );
    expect((await svc.search('strasse', 20, undefined, ctx)).totalMatches).toBe(0);
  });

  it('finds the same dataset without accents and keeps its published label and nested breadcrumb', async () => {
    const svc = await catalogue();
    const ctx = createMockContext();
    expect(await svc.search('inflation vis-a-vis', 20, undefined, ctx)).toMatchObject({
      totalMatches: 1,
      datasets: [
        {
          code: 'tipscp10',
          label: 'Core inflation differential vis-à-vis EA',
          themePath: ['Database by themes', 'Economy', 'Prices'],
        },
      ],
    });
  });

  it('ignores empty folds and names the caller’s word to drop after compatibility decomposition', async () => {
    const svc = await catalogue();
    const ctx = createMockContext();
    expect(await svc.search('\u0301', 20, undefined, ctx)).toEqual({
      datasets: [],
      totalMatches: 0,
    });
    expect(await svc.search('\u0301 inflátion ﷺ', 20, undefined, ctx)).toMatchObject({
      totalMatches: 0,
      wordRemovalCounts: [{ word: 'ﷺ', totalMatches: 1 }],
      unmatchedWords: ['ﷺ'],
    });
    const sharedToken = await svc.search('inflátion ﷺ الله', 20, undefined, ctx);
    expect(sharedToken.totalMatches).toBe(0);
    expect(sharedToken.wordRemovalCounts).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Browse
// ---------------------------------------------------------------------------

describe('EurostatCatalogueService — browse', () => {
  it('resolves theme case after exact matches and preserves canonical nested placements', async () => {
    const svc = await makeLoadedService([
      tocLine('Root', 'root', 'folder'),
      tocLine('    Economy', 'econ', 'folder'),
      tocLine('        National accounts', 'nama', 'folder'),
      tocLine('            GDP', 'gdp', 'dataset'),
      tocLine('    Other', 'other', 'folder'),
      tocLine('        National accounts elsewhere', 'nama', 'folder'),
      tocLine('    Exact uppercase', 'ECON', 'folder'),
    ]);
    const ctx = createMockContext();
    expect(await svc.browse('NAMA', ctx)).toMatchObject({
      themeCode: 'nama',
      items: [{ code: 'gdp' }],
      parentPath: ['Root', 'Economy', 'National accounts'],
      otherPlacements: [['Root', 'Other', 'National accounts elsewhere']],
    });
    expect(await svc.browse('ECON', ctx)).toMatchObject({ themeCode: 'ECON', items: [] });
    await expect(svc.browse('GDP', ctx)).rejects.toMatchObject({
      data: { reason: 'not_a_folder', themeCode: 'gdp', entryType: 'dataset' },
    });
  });
  it('returns root themes when themeCode is undefined', async () => {
    const svc = await makeLoadedService([
      tocLine('Database by themes', 'data', 'folder'),
      tocLine('    Economy', 'econ', 'folder'),
      tocLine('    Population', 'pop', 'folder'),
    ]);
    const ctx = createMockContext();
    const result = await svc.browse(undefined, ctx);
    expect(result.parentPath).toEqual([]);
    expect(result.items.map((i) => i.code)).toEqual(['econ', 'pop']);
  });

  it('unions the children of every depth-0 root at root level (#20)', async () => {
    // The live TOC carries two depth-0 folder roots; both roots' depth-1
    // children must surface at root, in root order (first root's, then second's).
    const svc = await makeLoadedService([
      tocLine('Database by themes', 'data', 'folder'),
      tocLine('    Economy', 'econ', 'folder'),
      tocLine('    Population', 'pop', 'folder'),
      tocLine('Cross cutting topics', 'data2', 'folder'),
      tocLine('    Tables on EU policy', 'tb_eu', 'folder'),
      tocLine('    Cross cutting', 'cc', 'folder'),
    ]);
    const ctx = createMockContext();
    const result = await svc.browse(undefined, ctx);
    expect(result.items.map((i) => i.code)).toEqual(['econ', 'pop', 'tb_eu', 'cc']);
  });

  it('returns children and parentPath for a valid themeCode', async () => {
    const svc = await makeLoadedService([
      tocLine('Database by themes', 'data', 'folder'),
      tocLine('    Economy', 'econ', 'folder'),
      tocLine('        National accounts', 'nama', 'folder'),
      tocLine('            GDP', 'nama_10_gdp', 'dataset', '', '1975', '2024'),
    ]);
    const ctx = createMockContext();
    const result = await svc.browse('nama', ctx);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.code).toBe('nama_10_gdp');
    expect(result.parentPath).toContain('Economy');
    expect(result.parentPath).toContain('National accounts');
  });

  it('throws not_found for an unknown theme code', async () => {
    const svc = await makeLoadedService([tocLine('Economy', 'econ', 'folder')]);
    const ctx = createMockContext();
    await expect(svc.browse('nonexistent_xyz', ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('throws not_a_folder with the dataset type when theme code refers to a dataset', async () => {
    const svc = await makeLoadedService([tocLine('GDP dataset', 'nama_10_gdp', 'dataset')]);
    const ctx = createMockContext();
    await expect(svc.browse('nama_10_gdp', ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'not_a_folder', themeCode: 'nama_10_gdp', entryType: 'dataset' },
    });
  });

  it('throws not_a_folder with the table type when theme code refers to a table', async () => {
    const svc = await makeLoadedService([tocLine('GDP table', 'nama_10_gdp_t', 'table')]);
    const ctx = createMockContext();
    await expect(svc.browse('nama_10_gdp_t', ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'not_a_folder', themeCode: 'nama_10_gdp_t', entryType: 'table' },
    });
  });

  it('hasChildren is true when folder has children', async () => {
    const svc = await makeLoadedService([
      tocLine('Root', 'root', 'folder'),
      tocLine('    Economy', 'econ', 'folder'),
      tocLine('        GDP', 'nama_10_gdp', 'dataset'),
    ]);
    const ctx = createMockContext();
    const result = await svc.browse(undefined, ctx);
    expect(result.items[0]?.code).toBe('econ');
    expect(result.items[0]?.hasChildren).toBe(true);
  });

  it('hasChildren is false when folder is empty', async () => {
    const svc = await makeLoadedService([
      tocLine('Root', 'root', 'folder'),
      tocLine('    Empty', 'empty', 'folder'),
    ]);
    const ctx = createMockContext();
    const result = await svc.browse(undefined, ctx);
    expect(result.items[0]?.hasChildren).toBe(false);
  });

  it('uses cached TOC on second call without re-fetching', async () => {
    const svc = await makeLoadedService([tocLine('Economy', 'econ', 'folder')]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ensureSpy = vi.spyOn(svc as any, 'ensureLoaded');
    const ctx = createMockContext();
    await svc.browse(undefined, ctx);
    await svc.browse(undefined, ctx);
    // ensureLoaded is called both times but fetchAndParseToc is not
    expect(ensureSpy).toHaveBeenCalledTimes(2);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fetchSpy = vi.spyOn(svc as any, 'fetchAndParseToc');
    // fetchAndParseToc should NOT have been called a second time (cache hit)
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('carries each dataset and table its last update date, and no folder one (#111)', async () => {
    const svc = await makeLoadedService([
      tocLine('Root', 'root', 'folder', ' '),
      tocLine('    Economy', 'econ', 'folder', ' '),
      tocLine('        National accounts', 'nama', 'folder', ' '),
      tocLine('            Quarterly', 'namq', 'dataset', '01.10.2026'),
      tocLine('        GDP', 'nama_10_gdp', 'dataset', '14.10.2026', '1975', '2025', 1_082_919),
      tocLine('        GDP per capita', 'tec00001', 'table', '08.10.2026', '2014', '2025', 300),
      tocLine('        Undated', 'nodate', 'dataset', '', '2000', '2020'),
    ]);
    const { items } = await svc.browse('econ', createMockContext());
    expect(items).toEqual([
      { code: 'nama', label: 'National accounts', type: 'folder', hasChildren: true },
      {
        code: 'nama_10_gdp',
        label: 'GDP',
        type: 'dataset',
        hasChildren: false,
        dataStart: '1975',
        dataEnd: '2025',
        lastUpdated: '14.10.2026',
        obsCount: 1_082_919,
      },
      {
        code: 'tec00001',
        label: 'GDP per capita',
        type: 'table',
        hasChildren: false,
        dataStart: '2014',
        dataEnd: '2025',
        lastUpdated: '08.10.2026',
        obsCount: 300,
      },
      {
        code: 'nodate',
        label: 'Undated',
        type: 'dataset',
        hasChildren: false,
        dataStart: '2000',
        dataEnd: '2020',
      },
    ]);
    // The root listing holds folders alone, so it gains nothing.
    expect((await svc.browse(undefined, createMockContext())).items).toEqual([
      { code: 'econ', label: 'Economy', type: 'folder', hasChildren: true },
    ]);
  });

  it('gives each merged DS-* collection the same lastUpdated search reports for it (#111)', async () => {
    const svc = await makeLoadedService([
      tocLine('Database by themes', 'data', 'folder', ' '),
      tocLine('    International trade in goods', 'ext_go', 'folder', ' '),
      tocLine('    Industry, trade and services', 'icts', 'folder', ' '),
    ]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internals = svc as any;
    internals.cache = internals.buildCache(
      internals.cache.entries,
      parseSdmxDataflowList(comextFixture('comext-dataflows.xml')),
      new Date(),
    );
    const ctx = createMockContext();
    const items = [
      ...(await svc.browse('ext_go_detail', ctx)).items,
      ...(await svc.browse('prom', ctx)).items,
    ];
    expect(items).toHaveLength(11);
    for (const item of items) {
      const [searched] = (await svc.search(item.code, 10, undefined, ctx)).datasets;
      expect(item.lastUpdated).toMatch(/^\d{2}\.\d{2}\.\d{4}$/);
      expect(item.lastUpdated).toBe(searched?.lastUpdated);
    }
    expect(items.find((i) => i.code === 'DS-059358')?.lastUpdated).toBe('16.09.2026');
  });
});

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

describe('EurostatCatalogueService — search', () => {
  it('returns matching datasets by case-insensitive label match', async () => {
    const svc = await makeLoadedService([
      tocLine('GDP and main components', 'nama_10_gdp', 'dataset'),
      tocLine('Population by age', 'demo_pjanind', 'dataset'),
      tocLine('Regional GDP data', 'reg_eco3gdp', 'dataset'),
    ]);
    const ctx = createMockContext();
    const { datasets, totalMatches } = await svc.search('gdp', 10, undefined, ctx);
    expect(totalMatches).toBe(2);
    expect(datasets.map((d) => d.code)).toContain('nama_10_gdp');
    expect(datasets.map((d) => d.code)).toContain('reg_eco3gdp');
  });

  it('ANDs whitespace tokens — every token must match, order-independent (#14)', async () => {
    const svc = await makeLoadedService([
      tocLine('Business demography by size class and NUTS 3 region', 'bd_size_r', 'dataset'),
      tocLine('Business demography by legal form', 'bd_legal', 'dataset'),
    ]);
    const ctx = createMockContext();
    // Non-contiguous, out-of-order tokens, all present only in the first label.
    const { datasets, totalMatches } = await svc.search(
      'business demography NUTS 3',
      10,
      undefined,
      ctx,
    );
    expect(totalMatches).toBe(1);
    expect(datasets[0]?.code).toBe('bd_size_r');
  });

  it('returns zero matches when any single token is absent (#14)', async () => {
    const svc = await makeLoadedService([
      tocLine('Business demography by size class', 'bd_size', 'dataset'),
    ]);
    const ctx = createMockContext();
    const { datasets, totalMatches } = await svc.search(
      'business demography trade',
      10,
      undefined,
      ctx,
    );
    expect(totalMatches).toBe(0);
    expect(datasets).toHaveLength(0);
  });

  it('matches tokens found only in the theme breadcrumb (#14)', async () => {
    const svc = await makeLoadedService([
      tocLine('Root', 'root', 'folder'),
      tocLine('    Regional statistics by NUTS classification', 'reg', 'folder'),
      tocLine('        Economic accounts', 'aact_eaa', 'dataset'),
    ]);
    const ctx = createMockContext();
    // "regional" lives only in the themePath — never in the label or code.
    const { datasets } = await svc.search('regional economic accounts', 10, undefined, ctx);
    expect(datasets.map((d) => d.code)).toContain('aact_eaa');
  });

  it('matches tokens found only in the dataset code (#14)', async () => {
    const svc = await makeLoadedService([
      tocLine('Gross domestic product', 'nama_10_gdp', 'dataset'),
    ]);
    const ctx = createMockContext();
    // "nama" appears only in the code, "gross" only in the label.
    const { datasets } = await svc.search('nama gross', 10, undefined, ctx);
    expect(datasets[0]?.code).toBe('nama_10_gdp');
  });

  it('excludes folder entries from search results', async () => {
    const svc = await makeLoadedService([
      tocLine('Economy', 'econ', 'folder'),
      tocLine('Economy and GDP', 'nama_10_gdp', 'dataset'),
    ]);
    const ctx = createMockContext();
    const { datasets } = await svc.search('economy', 10, undefined, ctx);
    // 'econ' folder matches by label but must be excluded; the matching dataset stays.
    expect(datasets.map((d) => d.code)).not.toContain('econ');
    expect(datasets.map((d) => d.code)).toContain('nama_10_gdp');
  });

  it('paginates with an opaque cursor — page size, nextCursor, no overlap or omission (#16)', async () => {
    const svc = await makeLoadedService([
      tocLine('GDP alpha', 'gdp_a', 'dataset'),
      tocLine('GDP beta', 'gdp_b', 'dataset'),
      tocLine('GDP gamma', 'gdp_c', 'dataset'),
      tocLine('GDP delta', 'gdp_d', 'dataset'),
      tocLine('GDP epsilon', 'gdp_e', 'dataset'),
    ]);
    const ctx = createMockContext();

    const page1 = await svc.search('gdp', 2, undefined, ctx);
    expect(page1.totalMatches).toBe(5);
    expect(page1.datasets).toHaveLength(2);
    expect(page1.nextCursor).toBeDefined();

    const page2 = await svc.search('gdp', 2, page1.nextCursor, ctx);
    expect(page2.datasets).toHaveLength(2);
    expect(page2.nextCursor).toBeDefined();

    const page3 = await svc.search('gdp', 2, page2.nextCursor, ctx);
    expect(page3.datasets).toHaveLength(1);
    // Last page carries no continuation cursor.
    expect(page3.nextCursor).toBeUndefined();

    // Every match retrieved exactly once, in stable order, across the three pages.
    const seen = [...page1.datasets, ...page2.datasets, ...page3.datasets].map((d) => d.code);
    expect(seen).toEqual(['gdp_a', 'gdp_b', 'gdp_c', 'gdp_d', 'gdp_e']);
  });

  it('respects the limit as the page size', async () => {
    const svc = await makeLoadedService([
      tocLine('GDP alpha', 'gdp_a', 'dataset'),
      tocLine('GDP beta', 'gdp_b', 'dataset'),
      tocLine('GDP gamma', 'gdp_c', 'dataset'),
    ]);
    const ctx = createMockContext();
    const { datasets, totalMatches, nextCursor } = await svc.search('gdp', 2, undefined, ctx);
    expect(totalMatches).toBe(3);
    expect(datasets).toHaveLength(2);
    expect(nextCursor).toBeDefined();
  });

  it('returns empty datasets array for no-match query', async () => {
    const svc = await makeLoadedService([tocLine('GDP dataset', 'nama_10_gdp', 'dataset')]);
    const ctx = createMockContext();
    const { datasets, totalMatches, nextCursor } = await svc.search(
      'xyz_nonexistent_123',
      10,
      undefined,
      ctx,
    );
    expect(datasets).toHaveLength(0);
    expect(totalMatches).toBe(0);
    expect(nextCursor).toBeUndefined();
  });

  it('includes themePath in results', async () => {
    const svc = await makeLoadedService([
      tocLine('Root', 'root', 'folder'),
      tocLine('    Economy', 'econ', 'folder'),
      tocLine('        GDP dataset', 'nama_10_gdp', 'dataset'),
    ]);
    const ctx = createMockContext();
    const { datasets } = await svc.search('gdp', 10, undefined, ctx);
    expect(datasets[0]?.themePath).toContain('Economy');
  });

  it('matches table type entries', async () => {
    const svc = await makeLoadedService([tocLine('Trade summary table', 'trade_sum', 'table')]);
    const ctx = createMockContext();
    const { datasets } = await svc.search('trade', 10, undefined, ctx);
    expect(datasets[0]?.type).toBe('table');
    expect(datasets[0]?.code).toBe('trade_sum');
  });

  it('handles unicode in labels', async () => {
    const svc = await makeLoadedService([tocLine('Données démographiques', 'demo_fr', 'dataset')]);
    const ctx = createMockContext();
    const { datasets } = await svc.search('données', 10, undefined, ctx);
    expect(datasets[0]?.code).toBe('demo_fr');
  });

  it('matches nothing for a whitespace-only query (#24)', async () => {
    const svc = await makeLoadedService([
      tocLine('GDP and main components', 'nama_10_gdp', 'dataset'),
      tocLine('Population by age', 'demo_pjanind', 'dataset'),
    ]);
    const ctx = createMockContext();
    const { datasets, totalMatches, nextCursor } = await svc.search('   ', 10, undefined, ctx);
    expect(totalMatches).toBe(0);
    expect(datasets).toHaveLength(0);
    expect(nextCursor).toBeUndefined();
  });

  it('matches nothing for an all-whitespace query of mixed blank characters (#24)', async () => {
    const svc = await makeLoadedService([tocLine('GDP', 'nama_10_gdp', 'dataset')]);
    const ctx = createMockContext();
    const { datasets, totalMatches } = await svc.search('\t\n  ', 10, undefined, ctx);
    expect(totalMatches).toBe(0);
    expect(datasets).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Search — spacing around punctuation and the words that block a match (#69)
// ---------------------------------------------------------------------------

describe('EurostatCatalogueService — punctuation spacing and blocking words (#69)', () => {
  /**
   * Verbatim lines of the 2026-10-14 TOC: every placement, with its ancestor folders, of
   * the datasets behind the issue's examples, plus labels spelling `Rev.2`, `Rev. 1.1`,
   * `2015 = 100`, `R&D`, `non-EU`, `15-64`, and `%`.
   */
  const EXCERPT = readFileSync(
    new URL('../fixtures/toc-2026-10-14-excerpt.tsv', import.meta.url),
    'utf8',
  );

  function excerptService(): EurostatCatalogueService {
    const svc = new EurostatCatalogueService(mockConfig, mockStorage);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parsed = (svc as any).parseToc(EXCERPT);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (svc as any).cache = {
      entries: parsed,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      codeIndex: (svc as any).buildCodeIndex(parsed),
      loadedAt: new Date(),
    };
    return svc;
  }

  const codesFor = async (svc: EurostatCatalogueService, query: string) =>
    (await svc.search(query, 100, undefined, createMockContext())).datasets.map((d) => d.code);

  /** In tier order (#101): sbs_ovw_smc carries "statistics" only in its breadcrumb, so it ranks last. */
  const SBS = ['sbs_sc_ovw', 'egr_mne_n2sc', 'egr_mne_empw', 'sbs_ovw_smc'];
  const RATES_QUERY = 'unemployment rates by sex age annual data';

  it('finds the spaced "Rev. 2" form of the first example (characterization)', async () => {
    const svc = excerptService();
    expect(
      await codesFor(svc, 'Enterprise statistics by size class and NACE Rev. 2 activity'),
    ).toEqual(SBS);
  });

  it('finds sbs_sc_ovw for "Rev.2", the same datasets as its spaced form', async () => {
    const svc = excerptService();
    expect(
      await codesFor(svc, 'Enterprise statistics by size class and NACE Rev.2 activity'),
    ).toEqual(SBS);
  });

  it('matches both catalogue spellings for "NACE Rev.2", and "Rev. 1.1" for "Rev.1.1"', async () => {
    const svc = excerptService();
    const rev2 = await codesFor(svc, 'NACE Rev.2');
    expect(rev2).toContain('ei_isse_q'); // "(NACE Rev.2)"
    expect(rev2).toEqual(expect.arrayContaining(['ei_isin_m', 'sbs_sc_ovw'])); // "(NACE Rev. 2)"
    expect(await codesFor(svc, 'Rev.1.1')).toEqual(['htec_emp_reg']); // "NACE Rev. 1.1"
    expect(await codesFor(svc, '2015=100')).toEqual(['ei_isin_m']); // "(2015 = 100)"
  });

  it('keeps the sets of queries that carry their own punctuation (characterization)', async () => {
    const svc = excerptService();
    expect(await codesFor(svc, 'R&D')).toEqual(['rd_p_persreg']);
    expect(await codesFor(svc, 'non-EU')).toEqual(['migr_resshare', 'tesem090']);
    expect(await codesFor(svc, '15-64')).toEqual(['tgs00007']);
    expect(await codesFor(svc, '%')).toEqual(['ei_lmhr_m', 'migr_resshare']);
    expect(await codesFor(svc, 'nama_10_gdp')).toEqual(['nama_10_gdp']);
  });

  it('names each word whose removal alone finds matches, with that count, in query order', async () => {
    const result = await excerptService().search(RATES_QUERY, 20, undefined, createMockContext());
    expect(result.totalMatches).toBe(0);
    expect(result.wordRemovalCounts).toEqual([
      { word: 'rates', totalMatches: 7 },
      { word: 'sex', totalMatches: 3 },
      { word: 'annual', totalMatches: 4 },
    ]);
  });

  it('counts exactly what the search without that word finds, any placement included', async () => {
    const svc = excerptService();
    const ctx = createMockContext();
    const { wordRemovalCounts } = await svc.search(RATES_QUERY, 20, undefined, ctx);
    expect(wordRemovalCounts?.length).toBeGreaterThan(0);
    for (const { word, totalMatches } of wordRemovalCounts ?? []) {
      const without = RATES_QUERY.split(' ')
        .filter((w) => w !== word)
        .join(' ');
      expect((await svc.search(without, 20, undefined, ctx)).totalMatches).toBe(totalMatches);
    }
  });

  it('quotes each word as typed and names a repeated word once', async () => {
    const result = await excerptService().search(
      'Unemployment RATES rates by Sex age annual data',
      20,
      undefined,
      createMockContext(),
    );
    expect(result.wordRemovalCounts?.map((c) => c.word)).toEqual(['RATES', 'Sex', 'annual']);
  });

  it('counts in one pass over the catalogue, never one search per word', async () => {
    /**
     * Dataset k holds every query word but the k-th from the end, so matching the query
     * checks nearly every word of every dataset before it misses. Counting the removals in
     * one pass costs about one more such scan; a search per word costs one per word, 200
     * here. Compared on thread CPU against the same scan with a dataset that matches,
     * where no removal is counted.
     */
    const words = Array.from({ length: 200 }, (_, i) => `w${String(i).padStart(3, '0')}`);
    const query = words.join(' ');
    const lacking = Array.from({ length: 64 }, (_, k) =>
      tocLine(
        `    ${words.filter((_, i) => i !== words.length - 1 - k).join(' ')}`,
        `lacks_${k}`,
        'dataset',
      ),
    );
    const counting = await makeLoadedService([tocLine('Root', 'root', 'folder'), ...lacking]);
    const matching = await makeLoadedService([
      tocLine('Root', 'root', 'folder'),
      ...lacking,
      tocLine(`    ${query}`, 'has_all', 'dataset'),
    ]);

    const result = await counting.search(query, 10, undefined, createMockContext());
    expect(result.totalMatches).toBe(0);
    expect(result.wordRemovalCounts).toEqual(
      words.slice(-64).map((word) => ({ word, totalMatches: 1 })),
    );

    const bestCpuMs = async (svc: EurostatCatalogueService) => {
      const ctx = createMockContext();
      await svc.search(query, 10, undefined, ctx); // builds the search text before timing
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run++) {
        const before = process.threadCpuUsage();
        await svc.search(query, 10, undefined, ctx);
        const { user, system } = process.threadCpuUsage(before);
        best = Math.min(best, (user + system) / 1000);
      }
      return best;
    };
    const countingMs = await bestCpuMs(counting);
    const matchingMs = await bestCpuMs(matching);
    expect(countingMs / Math.max(matchingMs, 0.05)).toBeLessThan(16);
  });

  it('names no word for a one-word query, a matching query, or one no single removal rescues', async () => {
    const svc = excerptService();
    const ctx = createMockContext();
    expect(await svc.search('zebra', 20, undefined, ctx)).toEqual({
      datasets: [],
      totalMatches: 0,
    });
    expect(
      (await svc.search('unemployment', 20, undefined, ctx)).wordRemovalCounts,
    ).toBeUndefined();
    expect(await svc.search('zebra crossings unemployment', 20, undefined, ctx)).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['zebra', 'crossings'],
    });
    expect(await svc.search('rates rates', 20, undefined, ctx)).not.toHaveProperty(
      'wordRemovalCounts',
    );
  });

  it('names the words no dataset carries, as typed, in query order, each once (#92)', async () => {
    const svc = excerptService();
    const ctx = createMockContext();
    // "tourism" files sbs_sc_ovw under the Tourism theme; neither other word is in the excerpt.
    expect(await svc.search('tourism Overnight stays overnight', 20, undefined, ctx)).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['Overnight', 'stays'],
    });
    // "tourism" and "unemployment" each match, never together, so no removal count applies.
    expect(await svc.search('tourism unemployment overnight', 20, undefined, ctx)).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['overnight'],
    });
  });

  it('flags a query none of whose words any dataset carries (#92)', async () => {
    const result = await excerptService().search(
      'overnight STAYS overnight',
      20,
      undefined,
      createMockContext(),
    );
    expect(result).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['overnight', 'STAYS'],
      allWordsUnmatched: true,
    });
  });

  it('reports a dead word beside its own removal count when the other words co-occur (#92)', async () => {
    const result = await excerptService().search(
      'Overnight overnight tourism',
      20,
      undefined,
      createMockContext(),
    );
    expect(result).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['Overnight'],
      wordRemovalCounts: [{ word: 'Overnight', totalMatches: 1 }],
    });
  });

  it('checks a word past a dataset’s second miss, so a late match keeps it off the list (#92)', async () => {
    /**
     * "delta" appears only in a dataset that already lacks two query words before it
     * ("alpha" and "gamma"), so a scan stopping at a dataset's second miss would call it dead.
     */
    const svc = await makeLoadedService([
      tocLine('Root', 'root', 'folder'),
      tocLine('    alpha beta', 'first', 'dataset'),
      tocLine('    gamma', 'second', 'dataset'),
      tocLine('    delta', 'third', 'dataset'),
    ]);
    const result = await svc.search(
      'alpha gamma delta epsilon',
      10,
      undefined,
      createMockContext(),
    );
    expect(result).toEqual({ datasets: [], totalMatches: 0, unmatchedWords: ['epsilon'] });
  });

  /** `count` distinct words, `w00` upward, none a substring of another. */
  const numberedWords = (count: number) =>
    Array.from({ length: count }, (_, i) => `w${String(i).padStart(2, '0')}`);

  it(`names the dead words of a ${MAX_UNMATCHED_WORD_CHECKS}-word query like any other (characterization)`, async () => {
    const words = numberedWords(MAX_UNMATCHED_WORD_CHECKS);
    const svc = await makeLoadedService([
      tocLine('Root', 'root', 'folder'),
      tocLine(`    ${words.slice(0, 15).join(' ')}`, 'first_half', 'dataset'),
      tocLine(`    ${words.slice(15, 30).join(' ')}`, 'second_half', 'dataset'),
    ]);
    expect(await svc.search(words.join(' '), 10, undefined, createMockContext())).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: words.slice(30),
      valuesNotSearched: 'too_many_words',
    });
  });

  it(`names dead words from the first ${MAX_UNMATCHED_WORD_CHECKS} distinct words, and flags a later word no text read holds`, async () => {
    const words = numberedWords(MAX_UNMATCHED_WORD_CHECKS + 2);
    const svc = await makeLoadedService([
      tocLine('Root', 'root', 'folder'),
      tocLine(`    ${words.slice(0, 15).join(' ')}`, 'first_half', 'dataset'),
      tocLine(`    ${words.slice(15, 30).join(' ')}`, 'second_half', 'dataset'),
      tocLine(`    ${words[MAX_UNMATCHED_WORD_CHECKS]}`, 'late_word', 'dataset'),
    ]);
    // A repeat of an early word adds no distinct word.
    const query = [...words, 'W00'].join(' ');
    expect(await svc.search(query, 10, undefined, createMockContext())).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: words.slice(30, MAX_UNMATCHED_WORD_CHECKS),
      unmatchedWordsPartial: true,
      valuesNotSearched: 'too_many_words',
    });
  });

  it(`flags no later word when a text read holds every word past the first ${MAX_UNMATCHED_WORD_CHECKS}`, async () => {
    const words = numberedWords(MAX_UNMATCHED_WORD_CHECKS + 2);
    const svc = await makeLoadedService([
      tocLine('Root', 'root', 'folder'),
      tocLine(`    ${words.filter((w) => w !== 'w05').join(' ')}`, 'all_but_one', 'dataset'),
    ]);
    expect(await svc.search(words.join(' '), 10, undefined, createMockContext())).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['w05'],
      wordRemovalCounts: [{ word: 'w05', totalMatches: 1 }],
      valuesNotSearched: 'too_many_words',
    });
  });

  /**
   * Thread CPU ms of the cheapest of three cold searches — the first over a snapshot, which
   * builds its search text — over a catalogue whose one dataset carries `label`.
   */
  async function coldSearchCpuMs(label: string, query: string): Promise<number> {
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run++) {
      const svc = await makeLoadedService([
        tocLine('Root', 'root', 'folder'),
        tocLine(`    ${label}`, 'long_label', 'dataset'),
      ]);
      const ctx = createMockContext();
      const before = process.threadCpuUsage();
      await svc.search(query, 10, undefined, ctx);
      const { user, system } = process.threadCpuUsage(before);
      best = Math.min(best, (user + system) / 1000);
    }
    return best;
  }

  const SIZES = [5_000, 20_000, 80_000, 320_000];
  const shapes: Record<string, (n: number) => { label: string; query: string }> = {
    'a long run of spaces between letters': (n) => ({
      label: `a${' '.repeat(n)}b`,
      query: 'zzz yyy',
    }),
    'mixed blank characters between letters': (n) => ({
      label: `x${'   '.repeat(n / 3)}y`,
      query: 'zzz yyy',
    }),
    'repeated openers with spaces': (n) => ({
      label: `a${' ('.repeat(n / 2)}b`,
      query: 'zzz yyy',
    }),
    'a caller query of repeated openers and spaces': (n) => ({
      label: 'Short label',
      query: `${'( '.repeat(n / 2)}zzz yyy`,
    }),
    'a caller query of distinct words': (n) => ({
      label: 'Short label',
      query: Array.from({ length: n / 8 }, (_, i) => `w${i}`).join(' '),
    }),
    // The two below match, so their results are ranked by tier (#101).
    'a matching caller query of repeated words': (n) => ({
      label: 'Short label',
      query: 'label '.repeat(n / 6),
    }),
    'a matching caller query of punctuated words': (n) => ({
      label: 'NACE Rev. 2',
      query: 'rev. '.repeat(n / 5),
    }),
  };

  for (const [shape, make] of Object.entries(shapes)) {
    it(`stays linear on ${shape}`, async () => {
      await coldSearchCpuMs('warm ( up', 'warm up'); // compile the regexes before timing
      const times: number[] = [];
      for (const n of SIZES) {
        const { label, query } = make(n);
        const ms = await coldSearchCpuMs(label, query);
        // Checked per size: a quadratic search fails here rather than running for minutes.
        expect(ms).toBeLessThan(250);
        times.push(ms);
      }
      const [smallest = 0, largest = 0] = [times[0], times[times.length - 1]];
      expect(largest / Math.max(smallest, 0.05)).toBeLessThan(256);
    });
  }

  /**
   * A catalogue of 12,000 datasets, about the size of the live one, whose labels each hold
   * every word of the queries below.
   */
  const wide = makeLoadedService([
    tocLine('Root', 'root', 'folder'),
    ...Array.from({ length: 12_000 }, (_, k) =>
      tocLine(`    Entry ${k} of a wide catalogue: label §1 x§1 x y 111`, `wide_${k}`, 'dataset'),
    ),
  ]);

  /** Thread CPU ms of the cheapest of three searches for `query`, its search text already built. */
  async function wideSearchCpuMs(query: string): Promise<number> {
    const svc = await wide;
    const ctx = createMockContext();
    await svc.search('label', 10, undefined, ctx);
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run++) {
      const before = process.threadCpuUsage();
      await svc.search(query, 10, undefined, ctx);
      const { user, system } = process.threadCpuUsage(before);
      best = Math.min(best, (user + system) / 1000);
    }
    return best;
  }

  /** Sizes doubling over 64×; shapes the fold regex works on stay below 80k characters. */
  const doublingFrom = (from: number) => Array.from({ length: 7 }, (_, k) => from * 2 ** k);
  const wideShapes: Record<string, { sizes: number[]; query: (n: number) => string }> = {
    'a query of matching words': {
      sizes: doublingFrom(1_000),
      query: (n) => 'label '.repeat(n / 6),
    },
    'line breaks after a punctuation mark': {
      sizes: doublingFrom(1_000),
      query: (n) => `${'§1 x'.repeat(n / 4)}\ny`,
    },
    'blank runs with carriage returns': {
      sizes: doublingFrom(1_000),
      query: (n) => `label${'  \r\n'.repeat(n / 4)}`,
    },
    'a long digit run': { sizes: doublingFrom(5_000), query: (n) => `label ${'1'.repeat(n)}` },
  };

  for (const [shape, { sizes, query }] of Object.entries(wideShapes)) {
    it(`matches across many datasets in time linear in the query on ${shape}`, async () => {
      await wideSearchCpuMs('warm up'); // compile the regexes before timing
      const times: number[] = [];
      for (const n of sizes) {
        const ms = await wideSearchCpuMs(query(n));
        // Checked per size: a super-linear search fails here rather than running for minutes.
        expect(ms).toBeLessThan(250);
        times.push(ms);
      }
      const [smallest = 0, largest = 0] = [times[0], times[times.length - 1]];
      expect(largest / Math.max(smallest, 0.05)).toBeLessThan(256);
    });
  }

  /** Queries no dataset of the wide catalogue matches: every one carries a word none holds. */
  const missShapes: Record<string, { sizes: number[]; query: (n: number) => string }> = {
    'distinct words': {
      sizes: doublingFrom(1_000),
      query: (n) => Array.from({ length: n / 8 }, (_, i) => `zq${i}`).join(' '),
    },
    'line breaks after a punctuation mark': {
      sizes: doublingFrom(1_000),
      query: (n) => `zq ${'§1 x'.repeat(n / 4)}\ny`,
    },
    'blank runs with carriage returns': {
      sizes: doublingFrom(1_000),
      query: (n) => `zq label${'  \r\n'.repeat(n / 4)}`,
    },
    'a long digit run': { sizes: doublingFrom(5_000), query: (n) => `zq ${'1'.repeat(n)}` },
  };

  for (const [shape, { sizes, query }] of Object.entries(missShapes)) {
    it(`answers a search that matches nothing in time linear in the query on ${shape}`, async () => {
      await wideSearchCpuMs('warm up'); // compile the regexes before timing
      const times: number[] = [];
      for (const n of sizes) {
        const ms = await wideSearchCpuMs(query(n));
        // Checked per size: a super-linear search fails here rather than running for minutes.
        expect(ms).toBeLessThan(250);
        times.push(ms);
      }
      const [smallest = 0, largest = 0] = [times[0], times[times.length - 1]];
      expect(largest / Math.max(smallest, 0.05)).toBeLessThan(256);
    });
  }
});

// ---------------------------------------------------------------------------
// Search — tier order (#101)
// ---------------------------------------------------------------------------

describe('EurostatCatalogueService — tier order (#101)', () => {
  /**
   * For "employment rate", in TOC order: a label holding both words where the phrase starts
   * mid-word, a dataset that has them only in its breadcrumb, the phrase at the label's start,
   * both words apart, and the phrase after a space.
   */
  const employment = [
    tocLine('Root', 'root', 'folder'),
    tocLine('    Unemployment rate - monthly data', 'une_rt_m', 'dataset'),
    tocLine('    Employment rates', 'lfsa_emprt', 'folder'),
    tocLine('        Persons in work by sex', 'lfsa_epgais', 'dataset'),
    tocLine('    Employment rates by sex, age and citizenship (%)', 'lfsa_ergan', 'dataset'),
    tocLine('    Rate of employment growth', 'tec00109', 'dataset'),
    tocLine('    Long-term employment rate', 'lfsa_ltrt', 'dataset'),
  ];
  const TIERED = ['lfsa_ergan', 'lfsa_ltrt', 'une_rt_m', 'tec00109', 'lfsa_epgais'];

  const codesFor = async (svc: EurostatCatalogueService, query: string) =>
    (await svc.search(query, 100, undefined, createMockContext())).datasets.map((d) => d.code);

  it('puts a label phrase at a word start first, then every word in label or code, then breadcrumb-only', async () => {
    const svc = await makeLoadedService(employment);
    expect(await codesFor(svc, 'employment rate')).toEqual(TIERED);
  });

  it('counts a word found only in the code toward the second tier', async () => {
    const svc = await makeLoadedService([
      tocLine('Root', 'root', 'folder'),
      tocLine('    GDP and main components', 'nama_10', 'folder'),
      tocLine('        Main aggregates', 'nama_main', 'dataset'),
      tocLine('    Main aggregates by region', 'gdp_r_main', 'dataset'),
    ]);
    // nama_main has "gdp" only in its breadcrumb; gdp_r_main has it in its code.
    expect(await codesFor(svc, 'gdp main')).toEqual(['gdp_r_main', 'nama_main']);
  });

  it('folds whitespace beside punctuation on the label and the query for the phrase', async () => {
    const svc = await makeLoadedService([
      tocLine('Root', 'root', 'folder'),
      tocLine('    Rev.2 tables by NACE', 'rev_first', 'dataset'),
      tocLine('    Turnover by NACE Rev. 2 activity', 'sts_trtu', 'dataset'),
    ]);
    // Only sts_trtu holds the phrase, once "Rev. 2" folds to "Rev.2" on whichever side it is spaced.
    expect(await codesFor(svc, 'NACE Rev.2')).toEqual(['sts_trtu', 'rev_first']);
    expect(await codesFor(svc, 'NACE Rev. 2')).toEqual(['sts_trtu', 'rev_first']);
  });

  it('ranks a code by its label and code, whichever placement supplied its themePath', async () => {
    const regional = tocLine('        Regional GDP by NUTS 2 region', 'nama_10r_2gdp', 'dataset');
    const perInhabitant = [
      tocLine('    Regional statistics', 'reg', 'folder'),
      tocLine('        GDP per inhabitant', 'tgs00005', 'dataset'),
    ];
    const economyFirst = await makeLoadedService([
      tocLine('Root', 'root', 'folder'),
      ...perInhabitant,
      tocLine('    Economy', 'econ', 'folder'),
      regional,
      tocLine('    Regional statistics', 'reg', 'folder'),
      regional,
    ]);
    const regionalFirst = await makeLoadedService([
      tocLine('Root', 'root', 'folder'),
      ...perInhabitant,
      regional,
      tocLine('    Economy', 'econ', 'folder'),
      regional,
    ]);
    const ctx = createMockContext();
    const first = await economyFirst.search('regional gdp', 10, undefined, ctx);
    const second = await regionalFirst.search('regional gdp', 10, undefined, ctx);
    // tgs00005 comes first in TOC order but has "regional" only in its breadcrumb.
    expect(first.datasets.map((d) => [d.code, d.themePath])).toEqual([
      ['nama_10r_2gdp', ['Root', 'Economy']],
      ['tgs00005', ['Root', 'Regional statistics']],
    ]);
    expect(second.datasets.map((d) => [d.code, d.themePath])).toEqual([
      ['nama_10r_2gdp', ['Root', 'Regional statistics']],
      ['tgs00005', ['Root', 'Regional statistics']],
    ]);
  });

  it('pages each match once, in tier order, across a page boundary inside a tier', async () => {
    const svc = await makeLoadedService(employment);
    const ctx = createMockContext();
    const page1 = await svc.search('employment rate', 3, undefined, ctx);
    const page2 = await svc.search('employment rate', 3, page1.nextCursor, ctx);
    // The second tier (une_rt_m, tec00109) straddles the boundary.
    expect(page1.datasets.map((d) => d.code)).toEqual(TIERED.slice(0, 3));
    expect(page2.datasets.map((d) => d.code)).toEqual(TIERED.slice(3));
    expect([page1.totalMatches, page2.totalMatches]).toEqual([5, 5]);
    expect(page2.nextCursor).toBeUndefined();

    const codes: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await svc.search('employment rate', 1, cursor, ctx);
      codes.push(...page.datasets.map((d) => d.code));
      cursor = page.nextCursor;
    } while (cursor);
    expect(codes).toEqual(TIERED);
  });

  it.each([5, Number.MAX_SAFE_INTEGER])(
    'returns no rows and no cursor at offset %s',
    async (offset) => {
      const svc = await makeLoadedService(employment);
      const ctx = createMockContext();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { entries, loadedAt } = (svc as any).cache;
      const past = encodeCursor({
        offset,
        limit: 3,
        query: 'employment rate',
        generation: loadedAt.getTime(),
        entryCount: entries.length,
      });
      const page = await svc.search('employment rate', 3, past, ctx);
      expect(page.datasets).toEqual([]);
      expect(page.totalMatches).toBe(5);
      expect(page.nextCursor).toBeUndefined();
    },
  );

  it('rejects a cursor whose walk length is missing, malformed, or past the snapshot', async () => {
    const svc = await makeLoadedService(employment);
    const ctx = createMockContext();
    const page1 = await svc.search('employment rate', 2, undefined, ctx);
    const { entryCount, ...unwalked } = JSON.parse(
      Buffer.from(page1.nextCursor ?? '', 'base64url').toString(),
    );
    expect(entryCount).toBe(employment.length);
    for (const forged of [undefined, -1, 1.5, '7', entryCount + 1]) {
      const cursor = encodeCursor({ ...unwalked, entryCount: forged });
      await expect(svc.search('employment rate', 2, cursor, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_cursor' },
      });
    }
  });

  it('applies the tiers to any word subset handed to searchTierOf', () => {
    const tierOf = searchTierOf(['employment', 'rate']);
    expect(tierOf('employment rates by sex', 'lfsa_ergan')).toBe(0);
    expect(tierOf('unemployment rate', 'une_rt_m')).toBe(1);
    expect(tierOf('persons in work', 'employment_x')).toBe(2);
    expect(searchTierOf(['RATE'])('unemployment rate', 'une_rt_m')).toBe(0);
    expect(searchTierOf(['employment'])('unemployment rate', 'une_rt_m')).toBe(1);
    expect(searchTierOf(['rate'])('persons in work', 'ratio_x')).toBe(2);
  });

  /** Thread CPU ms of the cheapest of five runs that build the tier test and rank a batch of labels. */
  function tierCpuMs(words: readonly string[]): number {
    const labels = [
      'employment rates by sex, age and citizenship (%)',
      'unemployment rate - monthly data',
      'gross domestic product (gdp) at current market prices by nuts 2 region',
      'enterprises by nace rev.2 activity (2015=100) §1 x',
    ];
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 5; run++) {
      const before = process.threadCpuUsage();
      const tierOf = searchTierOf(words);
      for (let n = 0; n < 25; n++) for (const label of labels) tierOf(label, 'lfsa_ergan');
      const { user, system } = process.threadCpuUsage(before);
      best = Math.min(best, (user + system) / 1000);
    }
    return best;
  }

  /** Sizes doubling over 64×; shapes the fold regex works on stay below 80k characters. */
  const doubling = (from: number) => Array.from({ length: 7 }, (_, k) => from * 2 ** k);
  const tierShapes: Record<string, { sizes: number[]; words: (n: number) => string[] }> = {
    'line breaks after a punctuation mark': {
      sizes: doubling(1_000),
      words: (n) => [`${'§1 x'.repeat(n / 4)}\ny`],
    },
    'blank runs with carriage returns': {
      sizes: doubling(1_000),
      words: (n) => ['  \r\n'.repeat(n / 4)],
    },
    'a query of repeated openers': {
      sizes: doubling(1_000),
      words: (n) => Array.from({ length: n / 2 }, () => '('),
    },
    'a long digit run': { sizes: doubling(5_000), words: (n) => ['1'.repeat(n)] },
    'a query of distinct words': {
      sizes: doubling(5_000),
      words: (n) => Array.from({ length: n / 8 }, (_, i) => `w${i}`),
    },
  };

  for (const [shape, { sizes, words }] of Object.entries(tierShapes)) {
    it(`ranks in linear time on ${shape}`, () => {
      tierCpuMs(['warm', 'up']); // compile the regexes before timing
      const times: number[] = [];
      for (const n of sizes) {
        const ms = tierCpuMs(words(n));
        // Checked per size: a quadratic scan fails here rather than running for minutes.
        expect(ms).toBeLessThan(250);
        times.push(ms);
      }
      const [smallest = 0, largest = 0] = [times[0], times[times.length - 1]];
      expect(largest / Math.max(smallest, 0.05)).toBeLessThan(256);
    });
  }
});

// ---------------------------------------------------------------------------
// Search — matching queries keep their pages and cursors (#103)
// ---------------------------------------------------------------------------

describe('EurostatCatalogueService — pages and cursors of matching searches (characterization)', () => {
  const EXCERPT = readFileSync(
    new URL('../fixtures/toc-2026-10-14-excerpt.tsv', import.meta.url),
    'utf8',
  );

  /**
   * Every page of `query`, three rows a page, over the excerpt as loaded at a fixed time.
   * The clock is held at that load time: the expected cursors encode it, and on the real
   * clock the copy would be past its TTL and the walk would page a live refresh instead.
   */
  async function walk(query: string) {
    const loadedAt = new Date('2026-11-08T12:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(loadedAt);
    try {
      const svc = new EurostatCatalogueService(mockConfig, mockStorage);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const parsed = (svc as any).parseToc(EXCERPT);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (svc as any).cache = {
        entries: parsed,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        codeIndex: (svc as any).buildCodeIndex(parsed),
        loadedAt,
      };
      const pages: Array<{ codes: string[]; keys: string[]; nextCursor?: string }> = [];
      const totals = new Set<number>();
      let cursor: string | undefined;
      do {
        const page = await svc.search(query, 3, cursor, createMockContext());
        totals.add(page.totalMatches);
        pages.push({
          codes: page.datasets.map((d) => d.code),
          keys: Object.keys(page).sort(),
          ...(page.nextCursor && { nextCursor: page.nextCursor }),
        });
        cursor = page.nextCursor;
      } while (cursor);
      return { pages, totals: [...totals] };
    } finally {
      vi.useRealTimers();
    }
  }

  const middle = ['datasets', 'nextCursor', 'totalMatches'];
  const last = ['datasets', 'totalMatches'];

  it('pages "NACE Rev.2" with the same rows and cursor', async () => {
    expect(await walk('NACE Rev.2')).toEqual({
      pages: [
        {
          codes: ['ei_isin_m', 'ei_isse_q', 'sbs_sc_ovw'],
          keys: middle,
          nextCursor:
            'eyJvZmZzZXQiOjMsImxpbWl0IjozLCJxdWVyeSI6Im5hY2UgcmV2LjIiLCJnZW5lcmF0aW9uIjoxNzk0MTM5MjAwMDAwLCJlbnRyeUNvdW50IjoxNDd9',
        },
        { codes: ['sbs_ovw_smc', 'egr_mne_n2sc', 'egr_mne_empw'], keys: last },
      ],
      totals: [6],
    });
  });

  it('pages repeated plurals with literal matches first and one additional singular row', async () => {
    const expanded = (offset: number) =>
      encodeCursor({
        offset,
        limit: 3,
        query: 'rates rates rates',
        generation: 1794139200000,
        entryCount: 147,
        expanded: true,
      });
    const keys = ['datasets', 'expansion', 'nextCursor', 'totalMatches'];
    expect(await walk('rates RATES rates')).toEqual({
      pages: [
        { codes: ['ei_isse_q', 'lfst_r_lfe2emprt', 'tgs00007'], keys, nextCursor: expanded(3) },
        { codes: ['met_lfu3rt', 'urt_lfu3rt', 'enps_lfsa_urgan'], keys, nextCursor: expanded(6) },
        { codes: ['enpe_lfsa_urgan', 'lfsa_urgaed', 'tps00066'], keys, nextCursor: expanded(9) },
        { codes: ['lfsa_ergan', 'tesem090', 'lfsa_ergaed'], keys, nextCursor: expanded(12) },
        { codes: ['tesem080', 'ei_lmhr_m'], keys: ['datasets', 'expansion', 'totalMatches'] },
      ],
      totals: [14],
    });
  });

  it('pages a repeated word beside a spaced punctuation form with the same rows and cursor', async () => {
    expect(await walk('nace NACE Rev. 2 activity')).toEqual({
      pages: [
        {
          codes: ['htec_emp_reg', 'sbs_sc_ovw', 'sbs_ovw_smc'],
          keys: middle,
          nextCursor:
            'eyJvZmZzZXQiOjMsImxpbWl0IjozLCJxdWVyeSI6Im5hY2UgbmFjZSByZXYuIDIgYWN0aXZpdHkiLCJnZW5lcmF0aW9uIjoxNzk0MTM5MjAwMDAwLCJlbnRyeUNvdW50IjoxNDd9',
        },
        { codes: ['egr_mne_n2sc', 'egr_mne_empw'], keys: last },
      ],
      totals: [5],
    });
  });
});

// ---------------------------------------------------------------------------
// Search — dimension value labels when no catalogue text matches (#103)
// ---------------------------------------------------------------------------

describe('EurostatCatalogueService — dimension value labels when no catalogue text matches (#103)', () => {
  /**
   * The issue's datasets under their TOC labels. namq_10_fcs is filed twice, first where its
   * text holds no "GDP"; reg_uk stands in for a dataset listing the Essex regions.
   */
  const TOC = [
    tocLine('Database by themes', 'data', 'folder'),
    tocLine('    Health care resources', 'hlth_res', 'folder'),
    tocLine('        Health graduates', 'hlth_rs_grd2', 'dataset'),
    tocLine('        Health personnel', 'hlth_rs_prs2', 'dataset'),
    tocLine('        Health graduates - historical data (1980-2021)', 'hlth_rs_grd', 'dataset'),
    tocLine(
      '        Health personnel (excluding nursing and caring professionals) - historical data (1980-2021)',
      'hlth_rs_prs1',
      'dataset',
    ),
    tocLine(
      '        Health personnel by NUTS 2 region - historical data (1993-2021)',
      'hlth_rs_prsrg',
      'dataset',
    ),
    tocLine('    Government finance statistics', 'gov', 'folder'),
    tocLine(
      '        Government deficit/surplus, debt and associated data',
      'gov_10dd_edpt1',
      'dataset',
    ),
    tocLine('    Household accounts', 'hh', 'folder'),
    tocLine(
      '        Household final consumption expenditure by durability - quarterly data',
      'namq_10_fcs',
      'dataset',
    ),
    tocLine('    Main GDP aggregates', 'namq_10_ma', 'folder'),
    tocLine(
      '        Household final consumption expenditure by durability - quarterly data',
      'namq_10_fcs',
      'dataset',
    ),
    tocLine('    Annual national accounts', 'nama_10', 'folder'),
    tocLine(
      '        Gross domestic product (GDP) and main components (output, expenditure and income) - annual data',
      'nama_10_gdp',
      'dataset',
    ),
    tocLine('    Prices', 'prc', 'folder'),
    tocLine(
      '        Harmonised index of consumer prices (HICP) - monthly data',
      'prc_hicp_ct',
      'dataset',
    ),
    tocLine('    Production in industry', 'sts_ind', 'folder'),
    tocLine('        Production in industry - monthly data', 'sts_inpr_m', 'dataset'),
    tocLine('    Regions', 'reg', 'folder'),
    tocLine('        Former regions of the United Kingdom', 'reg_uk', 'dataset'),
    tocLine('        Farm indicators by legal status', 'ef_mp_manleg', 'dataset'),
    tocLine('        Farm indicators by organisation', 'ef_mp_manorg', 'dataset'),
    tocLine('        City population', 'urb_cpop1', 'dataset'),
  ];

  /** Metabase rows (`dataset<TAB>dimension<TAB>code`), codes as Eurostat lists them for these datasets. */
  const METABASE = [
    'hlth_rs_grd2\tmed_spec\tDENT',
    'hlth_rs_grd2\tmed_spec\tMWS',
    'hlth_rs_grd2\tmed_spec\tPHARM',
    'hlth_rs_grd2\tunit\tNR',
    'hlth_rs_grd2\ttime\t2020',
    'hlth_rs_prs2\tmed_spec\tDENT',
    'hlth_rs_prs2\tmed_spec\tPHARM',
    'hlth_rs_prs2\tmed_spec\tPHYSIO',
    'hlth_rs_prs2\tunit\tNR',
    'hlth_rs_grd\tisco08\tOC221',
    'hlth_rs_grd\tisco08\tOC2262',
    'hlth_rs_prs1\tisco08\tOC2262',
    'hlth_rs_prs1\tisco08\tOC2264',
    'hlth_rs_prsrg\tisco08\tOC2262',
    'hlth_rs_prsrg\tisco08\tOC2264',
    'hlth_rs_prsrg\tgeo\tPL',
    'gov_10dd_edpt1\tna_item\tB1GQ',
    'gov_10dd_edpt1\tunit\tPC_GDP',
    'gov_10dd_edpt1\tgeo\tPL',
    'namq_10_fcs\tunit\tPC_GDP',
    'namq_10_fcs\tgeo\tPL',
    'nama_10_gdp\tna_item\tB1GQ',
    'nama_10_gdp\tunit\tPC_GDP',
    'nama_10_gdp\tgeo\tPL',
    'prc_hicp_ct\tcoicop18\tCP0511',
    'prc_hicp_ct\tcoicop18\tCP05311',
    'prc_hicp_ct\tcoicop18\tCP05403',
    'prc_hicp_ct\tgeo\tPL',
    'sts_inpr_m\tnace_r2\tC31',
    'sts_inpr_m\tnace_r2\tC3102',
    'sts_inpr_m\tgeo\tPL',
    'reg_uk\tgeo\tUKH3',
    'reg_uk\tgeo\tUKH33',
    'ef_mp_manleg\tgeo\tCH04',
    'ef_mp_manorg\tgeo\tCH04',
    'urb_cpop1\tcities\tCH002C',
  ].join('\n');

  /** The English names the global codelists give those codes. */
  const CODELISTS: Record<string, Record<string, string>> = {
    MED_SPEC: {
      DENT: 'Dentists',
      MWS: 'Midwives (EU recognised qualification)',
      PHARM: 'Pharmacists',
      PHYSIO: 'Physiotherapists',
    },
    ISCO08: { OC221: 'Medical doctors', OC2262: 'Pharmacists', OC2264: 'Physiotherapists' },
    UNIT: { NR: 'Number', PC_GDP: 'Percentage of gross domestic product (GDP)' },
    NA_ITEM: { B1GQ: 'Gross domestic product at market prices' },
    GEO: { PL: 'Poland', UKH3: 'Essex (NUTS 2021)', UKH33: 'Essex CC (NUTS 2010)', CH04: 'Zürich' },
    CITIES: { CH002C: 'Zurich (greater city)' },
    COICOP18: {
      CP0511: 'Furniture, furnishings and loose carpets (D)',
      CP05311: 'Major kitchen appliances (D)',
      CP05403: 'Kitchen utensils and articles (SD)',
    },
    NACE_R2: { C31: 'Manufacture of furniture', C3102: 'Manufacture of kitchen furniture' },
    // Labelled here only so that a search reading the time dimension would find "2020".
    TIME: { '2020': '2020' },
  };
  /** The codelist dump's SDMX structure message, holding {@link CODELISTS}. */
  const CODELIST_XML = `<?xml version="1.0" encoding="UTF-8"?><m:Structure><m:Structures><s:Codelists>${Object.entries(
    CODELISTS,
  )
    .map(
      ([id, codes]) =>
        `<s:Codelist id="${id}">${Object.entries(codes)
          .map(
            ([code, name]) =>
              `<s:Code id="${code}"><c:Name xml:lang="en">${name}</c:Name></s:Code>`,
          )
          .join('')}</s:Codelist>`,
    )
    .join('\n')}</s:Codelists></m:Structures></m:Structure>`;

  async function* oneChunk(text: string): AsyncGenerator<string> {
    yield text;
  }

  /** The index the loader builds from {@link METABASE} and {@link CODELIST_XML}. */
  const valueIndex = (): Promise<DimensionValueIndex> =>
    buildDimensionValueIndex(oneChunk(METABASE), oneChunk(CODELIST_XML));

  /** The catalogue over {@link TOC}, its dimension value index slot holding `slot`. */
  async function serviceWith(slot: Record<string, unknown>): Promise<EurostatCatalogueService> {
    const svc = await makeLoadedService(TOC);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (svc as any).valueIndex = { failures: 0, retryAt: 0, ...slot };
    return svc;
  }
  const ready = async () => serviceWith({ index: await valueIndex() });

  const search = (svc: EurostatCatalogueService, query: string, limit = 20, cursor?: string) =>
    svc.search(query, limit, cursor, createMockContext());

  const PHARM = { dimension: 'med_spec', code: 'PHARM', label: 'Pharmacists' };
  const OC2262 = { dimension: 'isco08', code: 'OC2262', label: 'Pharmacists' };
  const PL = { dimension: 'geo', code: 'PL', label: 'Poland' };
  const PC_GDP = {
    dimension: 'unit',
    code: 'PC_GDP',
    label: 'Percentage of gross domestic product (GDP)',
  };
  const PHARMACISTS = [
    'hlth_rs_grd2',
    'hlth_rs_prs2',
    'hlth_rs_grd',
    'hlth_rs_prs1',
    'hlth_rs_prsrg',
  ];
  const invalidCursor = {
    code: JsonRpcErrorCode.InvalidParams,
    data: { reason: 'invalid_cursor' },
  };

  // No test here reaches Eurostat; one that loads an index through fetch stubs its own.
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch is not available in this suite');
      }),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('finds hlth_rs_prs2 for "pharmacists" through med_spec=PHARM, beside every dataset with a Pharmacists value', async () => {
    const result = await search(await ready(), 'pharmacists');
    expect(result.datasets.map((d) => [d.code, d.matchedValues])).toEqual([
      ['hlth_rs_grd2', [PHARM]],
      ['hlth_rs_prs2', [PHARM]],
      ['hlth_rs_grd', [OC2262]],
      ['hlth_rs_prs1', [OC2262]],
      ['hlth_rs_prsrg', [OC2262]],
    ]);
    expect(result.datasets[1]).toEqual({
      code: 'hlth_rs_prs2',
      label: 'Health personnel',
      type: 'dataset',
      themePath: ['Database by themes', 'Health care resources'],
      matchedValues: [PHARM],
      matchedValueCount: 1,
    });
    expect(result).toMatchObject({ totalMatches: 5, matchedThroughValues: true });
    expect(result).not.toHaveProperty('nextCursor');
  });

  it('matches where a word begins a word of a label: "pharmacist" finds "Pharmacists", "sex" finds no "Essex"', async () => {
    const svc = await ready();
    expect((await search(svc, 'pharmacist')).datasets.map((d) => d.code)).toEqual(PHARMACISTS);
    expect((await search(svc, 'essex')).datasets.map((d) => [d.code, d.matchedValues])).toEqual([
      [
        'reg_uk',
        [
          { dimension: 'geo', code: 'UKH3', label: 'Essex (NUTS 2021)' },
          { dimension: 'geo', code: 'UKH33', label: 'Essex CC (NUTS 2010)' },
        ],
      ],
    ]);
    // Neither the time dimension nor a word inside a longer word is searched.
    expect(await search(svc, 'sex')).toEqual({ datasets: [], totalMatches: 0 });
    expect(await search(svc, '2020')).toEqual({ datasets: [], totalMatches: 0 });
  });

  it('pages through the same fallback results across accent spellings and keeps published labels', async () => {
    const svc = await ready();
    const first = await search(svc, 'Zürich', 1);
    expect(first).toMatchObject({
      totalMatches: 3,
      matchedThroughValues: true,
      datasets: [
        {
          code: 'ef_mp_manleg',
          matchedValues: [{ dimension: 'geo', code: 'CH04', label: 'Zürich' }],
        },
      ],
    });
    expect(first.nextCursor).toBeTypeOf('string');
    expect(await search(svc, 'Zurich', 1)).toEqual(first);
    const second = await search(svc, 'Zurich', 1, first.nextCursor);
    expect(second.datasets.map(({ code }) => code)).toEqual(['ef_mp_manorg']);
    expect(second.nextCursor).toBeTypeOf('string');
    const last = await search(svc, 'Zu\u0308rich', 1, second.nextCursor);
    expect(last.datasets.map(({ code }) => code)).toEqual(['urb_cpop1']);
    expect(last.nextCursor).toBeUndefined();
  });

  it('lists only the values for words a row’s own text lacks, fewer such words first, then by tier', async () => {
    const result = await search(await ready(), 'GDP Poland');
    // nama_10_gdp lists PC_GDP too, but "GDP" is in its label, so only Poland came through values.
    expect(result.datasets.map((d) => [d.code, d.themePath, d.matchedValues])).toEqual([
      ['nama_10_gdp', ['Database by themes', 'Annual national accounts'], [PL]],
      ['namq_10_fcs', ['Database by themes', 'Main GDP aggregates'], [PL]],
      ['gov_10dd_edpt1', ['Database by themes', 'Government finance statistics'], [PC_GDP, PL]],
    ]);
    expect(result.totalMatches).toBe(3);
  });

  it('ranks a row where one value carries every word ahead of one whose words sit in separate values', async () => {
    const svc = await ready();
    for (const query of ['kitchen furniture', 'Kitchen kitchen FURNITURE']) {
      const result = await search(svc, query);
      expect(result.datasets.map((d) => [d.code, d.matchedValues?.map((v) => v.code)])).toEqual([
        // C3102 "Manufacture of kitchen furniture" carries both words, so it leads C31.
        ['sts_inpr_m', ['C3102', 'C31']],
        ['prc_hicp_ct', ['CP0511', 'CP05311', 'CP05403']],
      ]);
    }
  });

  it('leaves a search the catalogue text answers as it was', async () => {
    const query = 'health personnel';
    const before = await search(await makeLoadedService(TOC), query);
    expect(before.datasets.map((d) => d.code)).toEqual([
      'hlth_rs_prs2',
      'hlth_rs_prs1',
      'hlth_rs_prsrg',
    ]);
    expect(await search(await ready(), query)).toEqual(before);
  });

  it('pages rows found through values once each, in order, two to a page', async () => {
    const svc = await ready();
    const pages: string[][] = [];
    const totals = new Set<number>();
    let cursor: string | undefined;
    do {
      const page = await search(svc, 'pharmacists', 2, cursor);
      pages.push(page.datasets.map((d) => d.code));
      totals.add(page.totalMatches);
      cursor = page.nextCursor;
    } while (cursor);
    expect(pages).toEqual([PHARMACISTS.slice(0, 2), PHARMACISTS.slice(2, 4), PHARMACISTS.slice(4)]);
    expect([...totals]).toEqual([5]);
  });

  it('rejects a cursor once the index refreshes mid-walk, and one without the index binding', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const first = await valueIndex();
    const svc = await serviceWith({ index: first });
    const page1 = await search(svc, 'pharmacists', 2);
    const { valueIndex: bound, ...unbound } = JSON.parse(
      Buffer.from(page1.nextCursor ?? '', 'base64url').toString(),
    );
    expect(bound).toBe(first.loadedAt);
    for (const forged of [
      encodeCursor(unbound),
      encodeCursor({ ...unbound, valueIndex: bound - 1 }),
    ]) {
      await expect(search(svc, 'pharmacists', 2, forged)).rejects.toMatchObject(invalidCursor);
    }
    expect((await search(svc, 'pharmacists', 2, page1.nextCursor)).datasets).toHaveLength(2);

    // A refresh lands a minute later, the catalogue unchanged.
    vi.setSystemTime(Date.now() + 60_000);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (svc as any).valueIndex.index = await valueIndex();
    await expect(search(svc, 'pharmacists', 2, page1.nextCursor)).rejects.toMatchObject(
      invalidCursor,
    );
    const restarted = await search(svc, 'pharmacists', 2);
    expect(restarted.datasets.map((d) => d.code)).toEqual(PHARMACISTS.slice(0, 2));
    expect((await search(svc, 'pharmacists', 2, restarted.nextCursor)).datasets).toHaveLength(2);
  });

  it('returns no rows and no cursor for an offset past the last row found through values', async () => {
    const index = await valueIndex();
    const svc = await serviceWith({ index });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { entries, loadedAt } = (svc as any).cache;
    const past = encodeCursor({
      offset: 5,
      limit: 2,
      query: 'pharmacists',
      generation: loadedAt.getTime(),
      entryCount: entries.length,
      valueIndex: index.loadedAt,
    });
    expect(await search(svc, 'pharmacists', 2, past)).toEqual({
      datasets: [],
      totalMatches: 5,
      matchedThroughValues: true,
    });
  });

  it('answers a zero-match search as before, plus index_unavailable, while the index loads or after it failed', async () => {
    const before = await makeLoadedService(TOC);
    const loading = await serviceWith({ loading: new Promise(() => {}) });
    const failed = await serviceWith({ failures: 1, retryAt: Date.now() + 60_000 });
    const loaded = await ready();
    expect(await search(before, 'pharmacists zqxw')).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['pharmacists', 'zqxw'],
      allWordsUnmatched: true,
    });
    expect(await search(before, 'personnel zqxw')).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['zqxw'],
      wordRemovalCounts: [{ word: 'zqxw', totalMatches: 3 }],
    });
    for (const query of ['pharmacists zqxw', 'personnel zqxw', 'DS-056120 pharmacists', 'zqxw']) {
      const today = await search(before, query);
      expect(await search(loading, query)).toEqual({
        ...today,
        valuesNotSearched: 'index_unavailable',
      });
      expect(await search(failed, query)).toEqual({
        ...today,
        valuesNotSearched: 'index_unavailable',
      });
    }
    // Single-word zero-match and catalogue-rescued queries keep their counts; 2+ word queries
    // against a loaded index now mark valuesSearched and reflect value-label matches (#123).
    expect(await search(loaded, 'zqxw')).toEqual({ datasets: [], totalMatches: 0 });
    expect(await search(loaded, 'personnel zqxw')).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['zqxw'],
      wordRemovalCounts: [{ word: 'zqxw', totalMatches: 3 }],
      valuesSearched: true,
    });
    expect(await search(loaded, 'pharmacists zqxw')).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['zqxw'],
      wordRemovalCounts: [{ word: 'zqxw', totalMatches: 5 }],
      valuesSearched: true,
    });
    expect(await search(loaded, 'DS-056120 pharmacists')).toEqual({
      datasets: [],
      totalMatches: 0,
      undisseminatedCodes: ['DS-056120'],
      unmatchedWords: ['DS-056120'],
      wordRemovalCounts: [{ word: 'DS-056120', totalMatches: 5 }],
      valuesSearched: true,
    });
  });

  it('uses value-label removal counts when catalogue text has 0 matches, and keeps catalogue counts when > 0 (#123)', async () => {
    const svc = await ready();
    // "GDP" matches 2 TOC datasets by catalogue text (nama_10_gdp + namq_10_fcs's second
    // placement) and 3 if value labels (gov_10dd_edpt1) were counted — catalogue count (2) must win.
    // "pharmacists" matches 0 by catalogue text and 5 via value labels.
    expect(await search(svc, 'GDP pharmacists')).toEqual({
      datasets: [],
      totalMatches: 0,
      wordRemovalCounts: [
        { word: 'GDP', totalMatches: 5 },
        { word: 'pharmacists', totalMatches: 2 },
      ],
      valuesSearched: true,
    });
    // Multi-placement deduplication: namq_10_fcs is listed twice in TOC (only placement 2 has "GDP").
    // Removing "zqxw" leaves "GDP Poland", which matches 3 unique TOC datasets through values.
    expect(await search(svc, 'GDP Poland zqxw')).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['zqxw'],
      wordRemovalCounts: [{ word: 'zqxw', totalMatches: 3 }],
      valuesSearched: true,
    });
    // Exact equality with searching without each reported word.
    for (const query of [
      'GDP pharmacists',
      'GDP Poland zqxw',
      'pharmacists production',
      'pharmacists zqxw',
      'Zürich zqxw',
    ]) {
      const res = await search(svc, query);
      expect(res.wordRemovalCounts?.length, query).toBeGreaterThan(0);
      for (const { word, totalMatches } of res.wordRemovalCounts ?? []) {
        const without = query
          .split(' ')
          .filter((w) => w !== word)
          .join(' ');
        expect((await search(svc, without)).totalMatches, `${query} without ${word}`).toBe(
          totalMatches,
        );
      }
    }
  });

  it('excludes value-matched TOC words from unmatchedWords, while keeping orphan metabase words unmatched (#123)', async () => {
    const metabaseWithOrphan = [
      METABASE,
      'orphan_only_in_metabase\tmed_spec\tPHARM',
      'orphan_only_in_metabase\tmed_spec\tORPH',
    ].join('\n');
    const codelistsWithOrphan = CODELIST_XML.replace(
      '<s:Codelist id="MED_SPEC">',
      '<s:Codelist id="MED_SPEC"><s:Code id="ORPH"><c:Name xml:lang="en">Orphanterm</c:Name></s:Code>',
    );
    const index = await buildDimensionValueIndex(
      oneChunk(metabaseWithOrphan),
      oneChunk(codelistsWithOrphan),
    );
    const svc = await serviceWith({ index });

    // Orphan dataset holding PHARM does NOT inflate TOC removal count (stays 5, not 6).
    expect(await search(svc, 'pharmacists zqxw')).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['zqxw'],
      wordRemovalCounts: [{ word: 'zqxw', totalMatches: 5 }],
      valuesSearched: true,
    });
    // "pharmacists" matches TOC value labels, so only zqxw and qjxv are unmatched (not allWordsUnmatched).
    expect(await search(svc, 'pharmacists zqxw qjxv')).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['zqxw', 'qjxv'],
      valuesSearched: true,
    });
    // All words truly unmatched keeps allWordsUnmatched: true.
    expect(await search(svc, 'zqxw qjxv')).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['zqxw', 'qjxv'],
      allWordsUnmatched: true,
      valuesSearched: true,
    });
    // DS-056120 + value-matched word + catalogue-matched word that never co-occur: only DS-056120 is unmatched.
    expect(await search(svc, 'DS-056120 pharmacists production')).toEqual({
      datasets: [],
      totalMatches: 0,
      undisseminatedCodes: ['DS-056120'],
      unmatchedWords: ['DS-056120'],
      valuesSearched: true,
    });
    // Word matching ONLY a metabase dataset absent from TOC stays unmatched and rescues nothing.
    expect(await search(svc, 'orphanterm zqxw')).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['orphanterm', 'zqxw'],
      allWordsUnmatched: true,
      valuesSearched: true,
    });
    expect(await search(svc, 'orphanterm zqxw qjxv')).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['orphanterm', 'zqxw', 'qjxv'],
      allWordsUnmatched: true,
      valuesSearched: true,
    });
    // All words match some TOC dataset (via catalogue or values), no single removal rescues: no unmatchedWords.
    expect(await search(svc, 'pharmacists essex production')).toEqual({
      datasets: [],
      totalMatches: 0,
      valuesSearched: true,
    });
  });

  it('preserves repeated words, punctuation, NFKD multi-token, shared tokens, comextListMissing, and mark sharing (#123)', async () => {
    const index = await valueIndex();
    const scanSpy = vi.spyOn(index, 'labelsAtWordStart');
    const svc = await serviceWith({ index });

    // Repeated words deduplicated as first typed; labelsAtWordStart runs at most once per distinct token.
    scanSpy.mockClear();
    expect(await search(svc, 'Pharmacists pharmacists ZQXW zqxw')).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['ZQXW'],
      wordRemovalCounts: [{ word: 'ZQXW', totalMatches: 5 }],
      valuesSearched: true,
    });
    const scannedTokens = scanSpy.mock.calls.map(([token]) => token);
    expect(new Set(scannedTokens).size).toBe(scannedTokens.length);

    // The comma no longer hides the five matches in the value index.
    expect(await search(svc, 'health pharmacists, production')).toEqual({
      datasets: [],
      totalMatches: 0,
      wordRemovalCounts: [{ word: 'production', totalMatches: 5 }],
      valuesSearched: true,
    });

    // NFKD multi-token word: removing "ﷺ" drops all 4 of its tokens and rescues 5 pharmacist datasets.
    expect(await search(svc, 'pharmacists ﷺ')).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['ﷺ'],
      wordRemovalCounts: [{ word: 'ﷺ', totalMatches: 5 }],
      valuesSearched: true,
    });
    // Shared NFKD token ("الله" has word === undefined): neither removal rescues.
    expect(await search(svc, 'pharmacists ﷺ الله')).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['ﷺ'],
      valuesSearched: true,
    });
    // Single NFKD multi-token word alone is a 1-word query: no removal counts or unmatchedWords.
    expect(await search(svc, 'ﷺ')).toEqual({ datasets: [], totalMatches: 0 });

    // comextListMissing keeps positive value-pass removal counts alongside the flag.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (svc as any).cache.comextRetryAt = Date.now() + 60_000;
    expect(await search(svc, 'pharmacists zqxw')).toEqual({
      datasets: [],
      totalMatches: 0,
      comextListMissing: true,
      unmatchedWords: ['zqxw'],
      wordRemovalCounts: [{ word: 'zqxw', totalMatches: 5 }],
      valuesSearched: true,
    });
  });

  it(`skips the pass past ${MAX_VALUE_SEARCH_WORDS} distinct words, a repeated word counted once`, async () => {
    const svc = await ready();
    const words = ['health', 'personnel', 'database', 'by', 'themes', 'care', 'resources'];
    const atBound = [...words, 'hlth_rs_prs2', 'heal', 'pharmacists'];
    expect(atBound).toHaveLength(MAX_VALUE_SEARCH_WORDS);
    expect(
      (await search(svc, atBound.join(' '))).datasets.map((d) => [d.code, d.matchedValues]),
    ).toEqual([['hlth_rs_prs2', [PHARM]]]);
    expect((await search(svc, `${atBound.join(' ')} HEAL`)).totalMatches).toBe(1);
    expect(await search(svc, `pers ${atBound.join(' ')}`)).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['pharmacists'],
      wordRemovalCounts: [{ word: 'pharmacists', totalMatches: 1 }],
      valuesNotSearched: 'too_many_words',
    });
  });

  it('answers at once while an index load is in flight', async () => {
    let settle: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          settle = resolve;
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const svc = await serviceWith({});
    expect(await search(svc, 'pharmacists')).toEqual({
      datasets: [],
      totalMatches: 0,
      valuesNotSearched: 'index_unavailable',
    });
    // A second search shares the load rather than starting another.
    await search(svc, 'pharmacists');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    settle?.(new Response('down', { status: 503 }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (svc as any).valueIndex.loading;
  });

  it('retries a failed load after a minute, doubling to the TOC refresh interval, and keeps a loaded index through a failed refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let serve: 'fail' | 'index' = 'fail';
    const loads: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        const url = String(input);
        const metabase = url.includes('/catalogue/metabase.txt.gz');
        if (metabase) loads.push(Date.now());
        if (serve === 'fail') return new Response('down', { status: 503 });
        return new Response(gzipSync(metabase ? METABASE : CODELIST_XML));
      }),
    );
    const svc = await serviceWith({});
    // The TOC refreshes on its own TTL meanwhile; that load is not under test.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(svc as any, 'fetchAndParseToc').mockImplementation(async () => makeCache(svc, TOC));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const slot = (svc as any).valueIndex;
    const call = async () => {
      await search(svc, 'pharmacists');
      await slot.loading;
    };
    const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

    await call();
    expect(loads).toHaveLength(1);
    // Seconds between attempts after each failure in a row: a minute, doubling, at most 12 hours.
    const backoffS = [60, 120, 240, 480, 960, 1_920, 3_840, 7_680, 15_360, 30_720, 43_200, 43_200];
    for (const [k, seconds] of backoffS.entries()) {
      advance(seconds * 1000 - 1);
      await call();
      expect(loads).toHaveLength(k + 1);
      advance(1);
      await call();
      expect(loads).toHaveLength(k + 2);
    }
    expect(await search(svc, 'pharmacists')).toMatchObject({
      valuesNotSearched: 'index_unavailable',
    });

    // A load that succeeds resets the backoff and answers the next search.
    serve = 'index';
    advance(43_200_000);
    await call();
    const index = slot.index;
    expect(index).toBeDefined();
    expect(slot).toMatchObject({ failures: 0, retryAt: 0 });
    expect((await search(svc, 'pharmacists')).totalMatches).toBe(5);
    const afterSuccess = loads.length;

    // The index is refreshed only once it is as old as the TOC's TTL.
    serve = 'fail';
    advance(43_200_000 - 1);
    await call();
    expect(loads).toHaveLength(afterSuccess);
    advance(1);
    await call();
    expect(loads).toHaveLength(afterSuccess + 1);

    // The refresh failed: the previous index stays in service, and the backoff starts over.
    expect(slot.index).toBe(index);
    expect((await search(svc, 'pharmacists')).totalMatches).toBe(5);
    advance(59_999);
    await call();
    expect(loads).toHaveLength(afterSuccess + 1);
    advance(1);
    await call();
    expect(loads).toHaveLength(afterSuccess + 2);
  });
});

// ---------------------------------------------------------------------------
// Browse — duplicate folder codes across theme branches (#32)
// ---------------------------------------------------------------------------

describe('EurostatCatalogueService — duplicate folder codes (#32)', () => {
  /**
   * The live TOC's shape: a primary tree and a cross-cutting tree that re-files a subset of
   * the same folders. Both roots carry the code `data`, and `hsw_ac` appears under each with
   * the cross-cutting copy missing one child.
   */
  const shadowedPlacements = [
    tocLine('Database by themes', 'data', 'folder'),
    tocLine('    Health and safety', 'hsw_ac', 'folder'),
    tocLine('        Accidents by activity', 'hsw_n2_01', 'dataset'),
    tocLine('        Accidents by severity', 'hsw_n2_02', 'dataset'),
    tocLine('        Accidents by age', 'hsw_n2_03', 'dataset'),
    tocLine('Cross cutting topics', 'data', 'folder'),
    tocLine('    Health and safety', 'hsw_ac', 'folder'),
    tocLine('        Accidents by activity', 'hsw_n2_01', 'dataset'),
  ];

  it('resolves a duplicated code to its first placement, not its last', async () => {
    const svc = await makeLoadedService(shadowedPlacements);
    const ctx = createMockContext();
    const result = await svc.browse('data', ctx);
    // Last-wins resolved this to "Cross cutting topics" and its single child; the primary
    // tree's branch was then unreachable by any theme_code.
    expect(result.parentPath).toEqual(['Database by themes']);
    expect(result.items.map((i) => i.code)).toEqual(['hsw_ac']);
    expect(result.otherPlacements).toEqual([['Cross cutting topics']]);
  });

  it('returns the fuller child set when placements differ', async () => {
    const svc = await makeLoadedService(shadowedPlacements);
    const ctx = createMockContext();
    const result = await svc.browse('hsw_ac', ctx);
    expect(result.items.map((i) => i.code)).toEqual(['hsw_n2_01', 'hsw_n2_02', 'hsw_n2_03']);
    expect(result.parentPath).toEqual(['Database by themes', 'Health and safety']);
  });

  it('discloses the branches it did not take', async () => {
    const svc = await makeLoadedService(shadowedPlacements);
    const ctx = createMockContext();
    const result = await svc.browse('hsw_ac', ctx);
    expect(result.otherPlacements).toEqual([['Cross cutting topics', 'Health and safety']]);
  });

  it('omits otherPlacements for a code with a single placement', async () => {
    const svc = await makeLoadedService([
      tocLine('Database by themes', 'data', 'folder'),
      tocLine('    Economy', 'econ', 'folder'),
      tocLine('        GDP', 'nama_10_gdp', 'dataset'),
    ]);
    const ctx = createMockContext();
    const result = await svc.browse('econ', ctx);
    expect(result.items.map((i) => i.code)).toEqual(['nama_10_gdp']);
    expect(result.otherPlacements).toBeUndefined();
    expect('otherPlacements' in result).toBe(false);
  });

  it('lists every extra placement when a code is filed more than twice', async () => {
    const svc = await makeLoadedService([
      tocLine('Primary', 'p', 'folder'),
      tocLine('    Shared', 'dup', 'folder'),
      tocLine('        Leaf', 'leaf_a', 'dataset'),
      tocLine('Secondary', 's', 'folder'),
      tocLine('    Shared', 'dup', 'folder'),
      tocLine('Tertiary', 't', 'folder'),
      tocLine('    Shared', 'dup', 'folder'),
    ]);
    const ctx = createMockContext();
    const result = await svc.browse('dup', ctx);
    expect(result.items.map((i) => i.code)).toEqual(['leaf_a']);
    expect(result.otherPlacements).toEqual([
      ['Secondary', 'Shared'],
      ['Tertiary', 'Shared'],
    ]);
  });

  it('ignores a dataset that happens to share the folder code', async () => {
    const svc = await makeLoadedService([
      tocLine('Primary', 'p', 'folder'),
      tocLine('    Shared', 'dup', 'folder'),
      tocLine('        Leaf', 'leaf_a', 'dataset'),
      tocLine('Secondary', 's', 'folder'),
      tocLine('    Shared', 'dup', 'dataset'),
    ]);
    const ctx = createMockContext();
    const result = await svc.browse('dup', ctx);
    expect(result.items.map((i) => i.code)).toEqual(['leaf_a']);
    // A dataset is not a branch — naming it as a placement would point the caller at a code
    // that browse cannot expand.
    expect(result.otherPlacements).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Search — duplicate codes across theme branches (#26)
// ---------------------------------------------------------------------------

describe('EurostatCatalogueService — search deduplication (#26)', () => {
  /** Same dataset code filed under two different parent folders, as the live TOC does. */
  const duplicatePlacements = [
    tocLine('Root', 'root', 'folder'),
    tocLine('    Prices', 'prc', 'folder'),
    tocLine('        HICP inflation contributions', 'prc_hicp_ctr', 'dataset'),
    tocLine('    Short-term indicators', 'sti', 'folder'),
    tocLine('        HICP inflation contributions', 'prc_hicp_ctr', 'dataset'),
    tocLine('        Inflation rate summary', 'tipscp10', 'table'),
  ];

  it('counts a code once in totalMatches and returns it once per page', async () => {
    const svc = await makeLoadedService(duplicatePlacements);
    const ctx = createMockContext();
    const { datasets, totalMatches } = await svc.search('inflation', 10, undefined, ctx);
    expect(totalMatches).toBe(2);
    expect(datasets.map((d) => d.code)).toEqual(['prc_hicp_ctr', 'tipscp10']);
  });

  it('keeps the first matching placement as the code its only themePath', async () => {
    const svc = await makeLoadedService(duplicatePlacements);
    const ctx = createMockContext();
    const { datasets } = await svc.search('inflation', 10, undefined, ctx);
    // Exactly one row for the doubly-filed code, carrying the earlier branch —
    // the later "Short-term indicators" placement must not appear at all.
    expect(datasets.filter((d) => d.code === 'prc_hicp_ctr').map((d) => d.themePath)).toEqual([
      ['Root', 'Prices'],
    ]);
  });

  it('does not let duplicates consume page slots', async () => {
    const svc = await makeLoadedService(duplicatePlacements);
    const ctx = createMockContext();
    // Two unique codes with a page size of 2 is exactly one full page — a duplicate
    // occupying a slot would push tipscp10 onto a second page.
    const page = await svc.search('inflation', 2, undefined, ctx);
    expect(page.datasets.map((d) => d.code)).toEqual(['prc_hicp_ctr', 'tipscp10']);
    expect(page.nextCursor).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Search — cursor binding (#28)
// ---------------------------------------------------------------------------

describe('EurostatCatalogueService — cursor binding (#28)', () => {
  const twoTopicCatalogue = [
    tocLine('Population alpha', 'pop_a', 'dataset'),
    tocLine('Population beta', 'pop_b', 'dataset'),
    tocLine('Population gamma', 'pop_c', 'dataset'),
    tocLine('Population delta', 'pop_d', 'dataset'),
    tocLine('Inflation alpha', 'inf_a', 'dataset'),
    tocLine('Inflation beta', 'inf_b', 'dataset'),
    tocLine('Inflation gamma', 'inf_c', 'dataset'),
    tocLine('Inflation delta', 'inf_d', 'dataset'),
  ];

  it('rejects a cursor minted for a different query instead of skipping matches', async () => {
    const svc = await makeLoadedService(twoTopicCatalogue);
    const ctx = createMockContext();
    const population = await svc.search('population', 3, undefined, ctx);
    expect(population.nextCursor).toBeDefined();

    await expect(svc.search('inflation', 3, population.nextCursor, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_cursor' },
    });
  });

  it('leaves the new query reachable from its own first page after a rejected cursor', async () => {
    const svc = await makeLoadedService(twoTopicCatalogue);
    const ctx = createMockContext();
    const population = await svc.search('population', 3, undefined, ctx);
    await svc.search('inflation', 3, population.nextCursor, ctx).catch(() => undefined);

    const inflation = await svc.search('inflation', 3, undefined, ctx);
    expect(inflation.datasets.map((d) => d.code)).toEqual(['inf_a', 'inf_b', 'inf_c']);
  });

  it('accepts a cursor whose query differs only in case and spacing', async () => {
    const svc = await makeLoadedService(twoTopicCatalogue);
    const ctx = createMockContext();
    const page1 = await svc.search('population', 2, undefined, ctx);
    const page2 = await svc.search('  POPULATION ', 2, page1.nextCursor, ctx);
    expect(page2.datasets.map((d) => d.code)).toEqual(['pop_c', 'pop_d']);
  });

  it('rejects a cursor issued against a TOC snapshot that has since refreshed (#23)', async () => {
    const svc = await makeLoadedService(twoTopicCatalogue);
    const ctx = createMockContext();
    const page1 = await svc.search('population', 2, undefined, ctx);
    expect(page1.nextCursor).toBeDefined();

    // A TTL refresh lands between the two pages, reordering the matched set.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (svc as any).cache = makeCache(
      svc,
      [tocLine('Population omega', 'pop_z', 'dataset'), ...twoTopicCatalogue],
      new Date(Date.now() + 1),
    );

    await expect(svc.search('population', 2, page1.nextCursor, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_cursor' },
    });
  });

  it('rejects a structurally valid cursor that carries no query binding', async () => {
    const svc = await makeLoadedService(twoTopicCatalogue);
    const ctx = createMockContext();
    const legacyCursor = encodeCursor({ offset: 3, limit: 3 });
    await expect(svc.search('inflation', 3, legacyCursor, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'invalid_cursor' },
    });
  });

  it('rejects a malformed cursor under the same invalid_cursor contract', async () => {
    const svc = await makeLoadedService(twoTopicCatalogue);
    const ctx = createMockContext();
    // Undecodable, structurally invalid, and truncated cursors must all reach the
    // caller as the declared contract reason, not as a bare InvalidParams.
    for (const garbage of ['not-a-real-cursor', '!!!!', 'eyJvZmZzZXQiOi0xLCJsaW1pdCI6M30']) {
      await expect(svc.search('population', 3, garbage, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_cursor' },
      });
    }
  });
});

// ---------------------------------------------------------------------------
// TOC cache TTL and refresh (#23)
// ---------------------------------------------------------------------------

describe('EurostatCatalogueService — TOC cache TTL (#23)', () => {
  /** Catalogue as first loaded: one theme under the root wrapper. */
  const loadedToc = [
    tocLine('Database by themes', 'data', 'folder'),
    tocLine('    Economy', 'econ', 'folder'),
  ];

  /** Catalogue as Eurostat publishes it later: a second theme and a dataset appear. */
  const upstreamToc = [
    tocLine('Database by themes', 'data', 'folder'),
    tocLine('    Economy', 'econ', 'folder'),
    tocLine('    Trade', 'trd', 'folder'),
    tocLine('        Trade volumes', 'trd_vol', 'dataset'),
  ];

  /** Replace the network fetch with a counted stub returning a parsed TOC. */
  function stubFetch(svc: EurostatCatalogueService, entries: string[]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (
      vi
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .spyOn(svc as any, 'fetchAndParseToc')
        .mockImplementation(async () => makeCache(svc, entries))
    );
  }

  it('serves a cache younger than the TTL without re-fetching', async () => {
    const svc = await makeLoadedService(loadedToc);
    const fetchSpy = stubFetch(svc, upstreamToc);
    const ctx = createMockContext();

    const result = await svc.browse(undefined, ctx);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.items.map((i) => i.code)).toEqual(['econ']);
  });

  it('refreshes once past the TTL and serves the new catalogue', async () => {
    const svc = await makeLoadedService(loadedToc);
    const fetchSpy = stubFetch(svc, upstreamToc);
    expireCache(svc);
    const ctx = createMockContext();

    const refreshed = await svc.browse(undefined, ctx);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(refreshed.items.map((i) => i.code)).toEqual(['econ', 'trd']);

    // The refreshed cache resets the clock — a follow-up call re-uses it.
    const followUp = await svc.browse(undefined, ctx);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(followUp.items.map((i) => i.code)).toEqual(['econ', 'trd']);
  });

  it('surfaces a dataset added upstream once the TTL has passed', async () => {
    const svc = await makeLoadedService(loadedToc);
    stubFetch(svc, upstreamToc);
    const ctx = createMockContext();

    expect((await svc.search('trade volumes', 10, undefined, ctx)).totalMatches).toBe(0);
    expireCache(svc);
    const afterRefresh = await svc.search('trade volumes', 10, undefined, ctx);
    expect(afterRefresh.datasets.map((d) => d.code)).toEqual(['trd_vol']);
  });

  it('shares one in-flight refresh across concurrent callers past the TTL', async () => {
    const svc = await makeLoadedService(loadedToc);
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fetchSpy = vi.spyOn(svc as any, 'fetchAndParseToc').mockImplementation(async () => {
      await gate;
      return makeCache(svc, upstreamToc);
    });
    expireCache(svc);
    const ctx = createMockContext();

    const both = Promise.all([
      svc.browse(undefined, ctx),
      svc.search('trade volumes', 10, undefined, ctx),
    ]);
    release?.();
    const [browsed, searched] = await both;

    // One fetch served both callers, and both saw the refreshed snapshot.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(browsed.items.map((i) => i.code)).toEqual(['econ', 'trd']);
    expect(searched.datasets.map((d) => d.code)).toEqual(['trd_vol']);
  });

  it('serves the last loaded catalogue when a refresh fails', async () => {
    const svc = await makeLoadedService(loadedToc);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(svc as any, 'fetchAndParseToc').mockRejectedValue(new Error('Eurostat unreachable'));
    expireCache(svc);
    const ctx = createMockContext();

    const result = await svc.browse(undefined, ctx);
    expect(result.items.map((i) => i.code)).toEqual(['econ']);
  });

  it('reports no load time for a catalogue inside its TTL or freshly refreshed (characterization)', async () => {
    const svc = await makeLoadedService(loadedToc);
    stubFetch(svc, upstreamToc);
    const ctx = createMockContext();

    expect(await svc.browse(undefined, ctx)).not.toHaveProperty('catalogueLoadedAt');
    expireCache(svc);
    expect(await svc.search('trade volumes', 10, undefined, ctx)).not.toHaveProperty(
      'catalogueLoadedAt',
    );
    expect(await svc.browse('econ', ctx)).not.toHaveProperty('catalogueLoadedAt');
  });

  it('reports when the catalogue it serves was loaded while a failed refresh holds it in service (#63)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const svc = await makeLoadedService(loadedToc);
      vi
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .spyOn(svc as any, 'fetchAndParseToc')
        .mockRejectedValueOnce(new Error('Eurostat unreachable'))
        .mockRejectedValueOnce(new Error('Eurostat unreachable'))
        .mockImplementationOnce(async () => makeCache(svc, upstreamToc));
      expireCache(svc);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const loadedAt = ((svc as any).cache.loadedAt as Date).toISOString();
      const ctx = createMockContext();

      // The call whose refresh failed, then calls inside the cooldown, a search and every browse.
      expect(await svc.search('economy', 10, undefined, ctx)).toMatchObject({
        catalogueLoadedAt: loadedAt,
      });
      vi.setSystemTime(Date.now() + 30_000);
      expect(await svc.browse(undefined, ctx)).toMatchObject({ catalogueLoadedAt: loadedAt });
      expect(await svc.browse('econ', ctx)).toMatchObject({ catalogueLoadedAt: loadedAt });
      expect(await svc.search('zebra', 10, undefined, ctx)).toMatchObject({
        totalMatches: 0,
        catalogueLoadedAt: loadedAt,
      });

      // The retry past the cooldown fails again: still the same copy, still disclosed.
      vi.setSystemTime(Date.now() + 31_000);
      expect(await svc.browse(undefined, ctx)).toMatchObject({ catalogueLoadedAt: loadedAt });

      // A refresh that succeeds ends the disclosure.
      vi.setSystemTime(Date.now() + 61_000);
      const recovered = await svc.browse(undefined, ctx);
      expect(recovered.items.map((i) => i.code)).toEqual(['econ', 'trd']);
      expect(recovered).not.toHaveProperty('catalogueLoadedAt');
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces a cold-start fetch failure to the caller', async () => {
    const svc = new EurostatCatalogueService(mockConfig, mockStorage);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(svc as any, 'fetchAndParseToc').mockRejectedValue(new Error('Eurostat unreachable'));
    const ctx = createMockContext();

    await expect(svc.browse(undefined, ctx)).rejects.toThrow('Eurostat unreachable');
  });

  it('retries the fetch on the next call after a failure', async () => {
    const svc = new EurostatCatalogueService(mockConfig, mockStorage);
    const fetchSpy = vi
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .spyOn(svc as any, 'fetchAndParseToc')
      .mockRejectedValueOnce(new Error('Eurostat unreachable'))
      .mockImplementationOnce(async () => makeCache(svc, loadedToc));
    const ctx = createMockContext();

    await expect(svc.browse(undefined, ctx)).rejects.toThrow('Eurostat unreachable');
    const result = await svc.browse(undefined, ctx);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(result.items.map((i) => i.code)).toEqual(['econ']);
  });

  it('holds a failed refresh off upstream for the cooldown, then retries', async () => {
    vi.useFakeTimers();
    try {
      const svc = await makeLoadedService(loadedToc);
      const fetchSpy = vi
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .spyOn(svc as any, 'fetchAndParseToc')
        .mockRejectedValueOnce(new Error('Eurostat unreachable'))
        .mockImplementationOnce(async () => makeCache(svc, upstreamToc));
      expireCache(svc);
      const ctx = createMockContext();

      // The first call past the TTL attempts the refresh and falls back to the cache.
      const duringOutage = await svc.browse(undefined, ctx);
      expect(duringOutage.items.map((i) => i.code)).toEqual(['econ']);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Callers inside the cooldown are served the same cache without a second
      // fetch — without the cooldown each of these would pay a full retry cycle.
      vi.setSystemTime(Date.now() + 30_000);
      const stillCoolingDown = await svc.browse(undefined, ctx);
      expect(stillCoolingDown.items.map((i) => i.code)).toEqual(['econ']);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Past the cooldown the next call tries again and picks up the new catalogue.
      vi.setSystemTime(Date.now() + 31_000);
      const recovered = await svc.browse(undefined, ctx);
      expect(recovered.items.map((i) => i.code)).toEqual(['econ', 'trd']);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the failure cooldown once a refresh succeeds', async () => {
    const svc = new EurostatCatalogueService(mockConfig, mockStorage);
    const fetchSpy = vi
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .spyOn(svc as any, 'fetchAndParseToc')
      .mockRejectedValueOnce(new Error('Eurostat unreachable'))
      .mockImplementation(async () => makeCache(svc, loadedToc));
    const ctx = createMockContext();

    // A cold-start failure arms the cooldown; the immediate retry succeeds.
    await expect(svc.browse(undefined, ctx)).rejects.toThrow('Eurostat unreachable');
    await svc.browse(undefined, ctx);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // An expiry still inside that original cooldown window refreshes rather than
    // being held off by the failure the successful load superseded.
    expireCache(svc);
    await svc.browse(undefined, ctx);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});

// ---------------------------------------------------------------------------
// An unavailable catalogue host on a cold start (#71)
// ---------------------------------------------------------------------------

describe('EurostatCatalogueService — an unavailable catalogue host on a cold start (#71)', () => {
  /**
   * Run `call` against a stubbed `fetch`, past the TOC's 1 s / 2 s / 4 s backoff (plus
   * jitter) without waiting it out, and return what it settled to with the fetch stub.
   */
  async function coldStart(
    respond: (url: URL) => Promise<Response>,
    call: (svc: EurostatCatalogueService) => Promise<unknown>,
  ) {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (input: unknown) => respond(new URL(String(input))));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const outcome = call(new EurostatCatalogueService(mockConfig, mockStorage)).then(
        (value) => value,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(60_000);
      const tocCalls = fetchMock.mock.calls.filter(([input]) =>
        String(input).includes('/catalogue/toc/'),
      ).length;
      return {
        outcome: (await outcome) as { code?: number; data?: Record<string, unknown> },
        tocCalls,
      };
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  }
  const unavailable = async () =>
    new Response('Service Unavailable', { status: 503, statusText: 'Service Unavailable' });

  it('fails a TOC answering 503 on every attempt as a retryable upstream_fault', async () => {
    const { outcome, tocCalls } = await coldStart(unavailable, (svc) =>
      svc.browse(undefined, createMockContext()),
    );
    expect(outcome.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(outcome.data).toMatchObject({ reason: 'upstream_fault', retryable: true, status: 503 });
    expect((outcome as unknown as Error).message).toContain('HTTP 503');
    expect(tocCalls).toBe(4);
  });

  it('fails an unreachable host the same way, for search too', async () => {
    const { outcome, tocCalls } = await coldStart(
      async () => {
        throw new TypeError('fetch failed');
      },
      (svc) => svc.search('gdp', 10, undefined, createMockContext()),
    );
    expect(outcome.data).toMatchObject({ reason: 'upstream_fault', retryable: true });
    expect((outcome as unknown as Error).message).toContain('could not be reached');
    expect(tocCalls).toBe(4);
  });

  it('answers from the TOC alone when only the Comext dataflow list is down (characterization)', async () => {
    const { outcome } = await coldStart(
      async (url) =>
        url.pathname.includes('/catalogue/toc/')
          ? new Response(
              buildTsv([
                tocLine('Database by themes', 'data', 'folder'),
                tocLine('    GDP and main components', 'nama_10_gdp', 'dataset'),
              ]),
            )
          : unavailable(),
      (svc) => svc.search('gdp', 10, undefined, createMockContext()),
    );
    expect(outcome).toMatchObject({ totalMatches: 1, comextListMissing: true });
  });
});

// ---------------------------------------------------------------------------
// Init/accessor pattern
// ---------------------------------------------------------------------------

describe('getEurostatCatalogueService', () => {
  it('returns the initialized service after init', () => {
    initEurostatCatalogueService(mockConfig, mockStorage);
    const svc = getEurostatCatalogueService();
    expect(svc).toBeInstanceOf(EurostatCatalogueService);
  });

  it('re-using getEurostatCatalogueService returns the same instance', () => {
    initEurostatCatalogueService(mockConfig, mockStorage);
    const a = getEurostatCatalogueService();
    const b = getEurostatCatalogueService();
    expect(a).toBe(b);
  });
});

// ---------------------------------------------------------------------------
// Search — singular retry on no-match (#128)
// ---------------------------------------------------------------------------

describe('EurostatCatalogueService — singular retry on no-match (#128)', () => {
  const TOC = [
    tocLine('Database by themes', 'data', 'folder'),
    tocLine('    Crime and criminal justice', 'crim', 'folder'),
    // Breadcrumb-only or lower-tier items placed before Tier 0 items to verify ranking.
    tocLine('        Recorded offences by offence category', 'crim_gen_reg', 'dataset'),
    tocLine('        Recorded offences - city statistics', 'met_crim_gen', 'dataset'),
    tocLine('        Crime by offence category - police data', 'crim_gen', 'dataset'),
    tocLine('        Intentional homicide offences by legal status', 'crim_hom_soff', 'dataset'),
    tocLine('        Homicide victim-offender relationship', 'crim_hom_vrel', 'dataset'),
    tocLine('        Standardised death rate due to homicide', 'sdg_16_10', 'dataset'),
    tocLine('        Intentional homicide victims per 100 000 inhabitants', 'tps00146', 'table'),
    tocLine('    Business demography', 'bd', 'folder'),
    tocLine(
      '        Registrations of new businesses and bankruptcy declarations - monthly',
      'sts_rb_m',
      'dataset',
    ),
    tocLine(
      '        Registrations of new businesses and bankruptcy declarations - quarterly',
      'sts_rb_q',
      'dataset',
    ),
    tocLine(
      '        Registrations of new businesses and bankruptcy declarations - annual',
      'sts_rb_a',
      'dataset',
    ),
    tocLine('    Health', 'hlth', 'folder'),
    tocLine('        Health personnel', 'hlth_rs_prs2', 'dataset'),
    tocLine('        Health personnel by NUTS 2', 'hlth_rs_prsrg', 'dataset'),
    tocLine('        Health sport participation', 'hlth_sport_cat', 'dataset'),
    tocLine('        Causes of death - malignant neoplasms (cancer)', 'tps00116', 'table'),
    tocLine('        Causes of death - cancer by NUTS 2 region', 'tgs00058', 'table'),
    tocLine('        Body mass index (BMI) - obesity', 'hlth_ehis_bm1b', 'dataset'),
    tocLine('        Obesity rate by body mass index (BMI)', 'sdg_02_10', 'dataset'),
    tocLine('        Chronic disease prevalence', 'hlth_cd_prev', 'dataset'),
    tocLine('        Communicable diseases overview', 'hlth_dis_pl', 'dataset'),
    tocLine('    Suicide rate statistics', 'suic_dir', 'folder'),
    tocLine('        Death by self-harm (historical)', 'tps00122', 'table'),
    tocLine('        Crude death rate due to suicide', 'tps00202', 'table'),
    tocLine('    House price index', 'hpi_dir', 'folder'),
    tocLine('        HICP - household equipment', 'teicp050', 'table'),
    tocLine('        Index of house price developments', 'prc_hpi_tier1', 'dataset'),
    tocLine('        House price index - annual data', 'prc_hpi_a', 'dataset'),
    tocLine('        House price index - quarterly data', 'prc_hpi_q', 'dataset'),
    tocLine('    Labour market', 'lm', 'folder'),
    tocLine('        Job vacancy rate - quarterly data', 'jvs_q_nace2', 'dataset'),
    tocLine('        Job vacancy rates - annual data', 'jvs_a_nace2', 'dataset'),
    tocLine('        Unemployment rates by sex and age', 'une_rt_a', 'dataset'),
    tocLine('    Environment and economy', 'env_econ', 'folder'),
    tocLine('        Greenhouse gases emissions', 'env_air_gge', 'dataset'),
    tocLine('        Industrial gas consumption', 'nrg_ind_gas', 'dataset'),
    tocLine('        Environmental taxes by activity', 'env_ac_tax', 'dataset'),
    tocLine('        Time series of species diversity', 'env_bio_sp', 'dataset'),
    tocLine('        Energy use by sector', 'nrg_use_sec', 'dataset'),
    tocLine('        Monetary base statistics', 'irt_base_m', 'dataset'),
    tocLine('        Accrual basis accounting', 'gov_basis_a', 'dataset'),
    tocLine('        Regional indicators for Bas-Rhin', 'reg_bas_rhin', 'dataset'),
    tocLine('        Big data analysis by activity', 'isoc_eb_bdn2', 'dataset'),
    tocLine('        Hospital discharges by diagnosis', 'hlth_rinpat1_reg', 'dataset'),
    tocLine('        Work health problem by type of diagnose', 'hsw_pb5', 'dataset'),
    tocLine('        Inland waterway transport by type of cargo', 'iww_go_atyca', 'dataset'),
    tocLine('        Households with expenditure greater than zero', 'hbs_exp_t123b', 'dataset'),
    tocLine('        Agricultural holdings by legal status', 'ef_mp_manleg', 'dataset'),
    tocLine('        Asylum applications by citizenship', 'migr_asyapp', 'dataset'),
    tocLine('        Political participation by country', 'ilc_pol_part', 'dataset'),
    tocLine('        Trade by partner', 'ext_trd_p', 'dataset'),
    tocLine('        Vehicles and road transport', 'road_eqr', 'dataset'),
    tocLine('        Rail and airport segments', 'tran_seg', 'dataset'),
    tocLine('        AI technologies in enterprises', 'isoc_eb_ai', 'dataset'),
    tocLine('        Printed media statistics', 'cult_trd_prd', 'dataset'),
  ];

  const METABASE = [
    'crim_gen_reg\ticcs\tICCS0501',
    'crim_gen_reg\ticcs\tICCS0401',
    'crim_gen_reg\ticcs\tICCS0502',
    'met_crim_gen\ticcs\tICCS0501',
    'met_crim_gen\ticcs\tICCS0401',
    'met_crim_gen\ticcs\tICCS0502',
    'crim_gen\ticcs\tICCS0501',
    'crim_gen\ticcs\tICCS0401',
    'crim_gen\ticcs\tICCS0502',
    'road_eqr\ticcs\tICCS05022',
    'hlth_rs_prs2\tmed_spec\tPHYSIO',
    'hlth_rs_prsrg\tmed_spec\tPHYSIO',
    'hlth_rs_prs2\tact\tSPORTS',
    'hlth_rs_prsrg\tact\tSPORTS',
    'hlth_sport_cat\tact\tSPORTS',
    'ext_trd_p\tpartner\tCN',
    'ext_trd_p\tpartner\tUS',
    'ilc_pol_part\tact\tPOLITICAL',
    'tran_seg\tseg\tLOS_AIR',
    'tran_seg\tseg\tFR_SENS',
    'tran_seg\tseg\tFR_GAZ',
    'tran_seg\tseg\tCANO_LIMON',
    'tran_seg\tseg\tOBO_RAIL',
    'hlth_cd_prev\ticd10\tSENSE_ORG',
    'isoc_eb_ai\tindic_is\tAI_SYNTH',
    'isoc_eb_ai\tindic_is\tANALYSE_DATA',
    'cult_trd_prd\tprod\tPRMED',
  ].join('\n');

  const CODELIST_XML = [
    '<?xml version="1.0" encoding="UTF-8"?><m:Structure><m:Structures><s:Codelists>',
    '<s:Codelist id="ICCS">',
    '<s:Code id="ICCS0501"><c:Name xml:lang="en">Burglary</c:Name></s:Code>',
    '<s:Code id="ICCS0401"><c:Name xml:lang="en">Robbery</c:Name></s:Code>',
    '<s:Code id="ICCS0502"><c:Name xml:lang="en">Theft</c:Name></s:Code>',
    '<s:Code id="ICCS05022"><c:Name xml:lang="en">Car theft</c:Name></s:Code>',
    '</s:Codelist>',
    '<s:Codelist id="MED_SPEC">',
    '<s:Code id="PHYSIO"><c:Name xml:lang="en">Physiotherapists</c:Name></s:Code>',
    '</s:Codelist>',
    '<s:Codelist id="ACT">',
    '<s:Code id="SPORTS"><c:Name xml:lang="en">Sports activities</c:Name></s:Code>',
    '<s:Code id="POLITICAL"><c:Name xml:lang="en">Political engagement</c:Name></s:Code>',
    '</s:Codelist>',
    '<s:Codelist id="PARTNER">',
    '<s:Code id="CN"><c:Name xml:lang="en">China</c:Name></s:Code>',
    '<s:Code id="US"><c:Name xml:lang="en">US</c:Name></s:Code>',
    '</s:Codelist>',
    '<s:Codelist id="SEG">',
    '<s:Code id="LOS_AIR"><c:Name xml:lang="en">LOS ANGELES airport</c:Name></s:Code>',
    '<s:Code id="FR_SENS"><c:Name xml:lang="en">Sens - Villeneuve</c:Name></s:Code>',
    '<s:Code id="FR_GAZ"><c:Name xml:lang="en">Gare de Gaz</c:Name></s:Code>',
    '<s:Code id="CANO_LIMON"><c:Name xml:lang="en">Colombia - Cano-Limon</c:Name></s:Code>',
    '<s:Code id="OBO_RAIL"><c:Name xml:lang="en">Oberhausen Hbf Obo</c:Name></s:Code>',
    '</s:Codelist>',
    '<s:Codelist id="ICD10">',
    '<s:Code id="SENSE_ORG"><c:Name xml:lang="en">Disorders of the sense organs</c:Name></s:Code>',
    '</s:Codelist>',
    '<s:Codelist id="INDIC_IS">',
    '<s:Code id="AI_SYNTH"><c:Name xml:lang="en">Speech synthesis tools</c:Name></s:Code>',
    '<s:Code id="ANALYSE_DATA"><c:Name xml:lang="en">Analyse data with spreadsheets</c:Name></s:Code>',
    '</s:Codelist>',
    '<s:Codelist id="PROD">',
    '<s:Code id="PRMED"><c:Name xml:lang="en">Materials related to these products</c:Name></s:Code>',
    '</s:Codelist>',
    '</s:Codelists></m:Structures></m:Structure>',
  ].join('');

  async function* oneChunk(text: string): AsyncGenerator<string> {
    yield text;
  }

  const buildIndex = () => buildDimensionValueIndex(oneChunk(METABASE), oneChunk(CODELIST_XML));

  async function serviceWith(
    slot: Record<string, unknown>,
    tocLines: string[] = TOC,
  ): Promise<EurostatCatalogueService> {
    const svc = await makeLoadedService(tocLines);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (svc as any).valueIndex = { failures: 0, retryAt: 0, ...slot };
    return svc;
  }

  const ready = async () => serviceWith({ index: await buildIndex() });
  const search = (svc: EurostatCatalogueService, query: string, limit = 20, cursor?: string) =>
    svc.search(query, limit, cursor, createMockContext());

  const invalidCursor = {
    code: JsonRpcErrorCode.InvalidParams,
    data: { reason: 'invalid_cursor' },
  };

  it('prefers literal placements and promotes singular phrases in the same group', async () => {
    const svc = await serviceWith({ index: await buildIndex() }, [
      tocLine('House prices', 'prices', 'folder'),
      tocLine('    Household energy prices', 'energy', 'dataset'),
      tocLine('    House price index', 'hpi', 'dataset'),
      tocLine('House price', 'price', 'folder'),
      tocLine('    Annual index', 'annual', 'dataset'),
      tocLine('    Quarterly index', 'quarterly', 'dataset'),
      tocLine('House prices annual', 'other', 'folder'),
      tocLine('    Annual index', 'annual', 'dataset'),
    ]);
    const first = await search(svc, 'house prices', 2);
    expect(first.datasets.map((d) => d.code)).toEqual(['hpi', 'energy']);
    expect(first.totalMatches).toBe(4);
    expect((await search(svc, 'house prices', 2, first.nextCursor)).datasets).toMatchObject([
      { code: 'annual', themePath: ['House prices annual'] },
      { code: 'quarterly' },
    ]);
    await expect(search(svc, 'house prices,', 2, first.nextCursor)).rejects.toMatchObject(
      invalidCursor,
    );
  });

  it('does not expand ambiguous words or add a match from a singular code fragment', async () => {
    const svc = await makeLoadedService([
      tocLine('News, AIDS, securities, arms and rates', 'literal', 'dataset'),
      tocLine('New financial aid and security', 'tour_arm_rate', 'dataset'),
    ]);
    for (const query of ['news', 'AIDS', 'securities', 'arms', 'rates']) {
      expect((await search(svc, query)).datasets.map((d) => d.code)).toEqual(['literal']);
    }
  });

  it('keeps baseline queries that already match typed catalogue or value labels unchanged', async () => {
    const svc = await ready();
    // "sports" and "physiotherapists" match via typed value labels — must NOT drop to singular catalogue.
    const sports = await search(svc, 'sports');
    expect(sports).toMatchObject({ totalMatches: 3, matchedThroughValues: true });
    expect(sports).not.toHaveProperty('matchedSingularQueries');

    const physio = await search(svc, 'physiotherapists');
    expect(physio).toMatchObject({ totalMatches: 2, matchedThroughValues: true });
    expect(physio).not.toHaveProperty('matchedSingularQueries');

    for (const query of ['series', 'species', 'diseases', 'gases', 'taxes', 'unemployment rates']) {
      const res = await search(svc, query);
      expect(res.totalMatches, query).toBeGreaterThan(0);
      expect(res, query).not.toHaveProperty('matchedSingularQueries');
      expect(res, query).not.toHaveProperty('matchedThroughValues');
    }
  });

  it('rescues catalogue plural queries in singular-aware tier order and names only matched forms', async () => {
    const svc = await ready();

    const homicides = await search(svc, 'homicides');
    expect(homicides.datasets.map((d) => d.code)).toEqual([
      'crim_hom_soff',
      'crim_hom_vrel',
      'sdg_16_10',
      'tps00146',
    ]);
    expect(homicides.matchedSingularQueries).toEqual(['homicide']);
    expect(homicides).not.toHaveProperty('matchedThroughValues');

    const bankruptcies = await search(svc, 'bankruptcies');
    expect(bankruptcies.datasets.map((d) => d.code)).toEqual(['sts_rb_m', 'sts_rb_q', 'sts_rb_a']);
    expect(bankruptcies.matchedSingularQueries).toEqual(['bankruptcy']);

    const cancerDeaths = await search(svc, 'cancer deaths');
    expect(cancerDeaths.datasets.map((d) => d.code)).toEqual(['tps00116', 'tgs00058']);
    expect(cancerDeaths.matchedSingularQueries).toEqual(['cancer death']);

    // Tier 1 (tps00202: both "suicide" and "rate" in label) leads Tier 2 (tps00122: breadcrumb-only).
    const suicideRates = await search(svc, 'suicide rates');
    expect(suicideRates.datasets.map((d) => d.code)).toEqual(['tps00202', 'tps00122']);
    expect(suicideRates.matchedSingularQueries).toEqual(['suicide rate']);

    // Tier 0 (sdg_02_10: "obesity rate" phrase) leads Tier 2 (hlth_ehis_bm1b: "rate" only via breadcrumb/etc., or no rate).
    const obesityRates = await search(
      await serviceWith({ index: await buildIndex() }, [
        tocLine('Database by themes', 'data', 'folder'),
        tocLine('    Obesity rate indicators', 'ob_dir', 'folder'),
        tocLine('        Body mass index (BMI) by sex', 'hlth_ehis_bm1b', 'dataset'),
        tocLine('        Obesity rate by body mass index (BMI)', 'sdg_02_10', 'dataset'),
      ]),
      'obesity rates',
    );
    expect(obesityRates.datasets.map((d) => d.code)).toEqual(['sdg_02_10', 'hlth_ehis_bm1b']);
    expect(obesityRates.matchedSingularQueries).toEqual(['obesity rate']);

    // Tier 0 (prc_hpi_a, prc_hpi_q: "house price index") leads Tier 1 (prc_hpi_tier1) and Tier 2 (teicp050).
    const hpi = await search(svc, 'house price indexes');
    expect(hpi.datasets.map((d) => d.code)).toEqual([
      'prc_hpi_a',
      'prc_hpi_q',
      'prc_hpi_tier1',
      'teicp050',
    ]);
    // Only matched form "index", never "indexe".
    expect(hpi.matchedSingularQueries).toEqual(['house price index']);
  });

  it('rescues value-label plural queries with matchedValues, matchedThroughValues, and matched forms', async () => {
    const svc = await ready();

    const burglaries = await search(svc, 'burglaries');
    expect(burglaries).toMatchObject({
      totalMatches: 3,
      matchedThroughValues: true,
      matchedSingularQueries: ['burglary'],
    });
    expect(burglaries.datasets.map((d) => [d.code, d.matchedValues])).toEqual([
      ['crim_gen_reg', [{ dimension: 'iccs', code: 'ICCS0501', label: 'Burglary' }]],
      ['met_crim_gen', [{ dimension: 'iccs', code: 'ICCS0501', label: 'Burglary' }]],
      ['crim_gen', [{ dimension: 'iccs', code: 'ICCS0501', label: 'Burglary' }]],
    ]);

    const robberies = await search(svc, 'robberies');
    expect(robberies).toMatchObject({
      totalMatches: 3,
      matchedThroughValues: true,
      matchedSingularQueries: ['robbery'],
    });

    const thefts = await search(svc, 'thefts');
    expect(thefts).toMatchObject({
      totalMatches: 4,
      matchedThroughValues: true,
      matchedSingularQueries: ['theft'],
    });

    const carThefts = await search(svc, 'car thefts');
    expect(carThefts).toMatchObject({
      totalMatches: 1,
      matchedThroughValues: true,
      matchedSingularQueries: ['car theft'],
    });
    expect(carThefts.datasets[0]?.code).toBe('road_eqr');
  });

  it('reports only matched candidates for dual-candidate words and never maps uses -> us', async () => {
    const svc = await ready();

    const chronicDiseases = await search(svc, 'chronic diseases');
    expect(chronicDiseases.datasets.map((d) => d.code)).toEqual(['hlth_cd_prev']);
    expect(chronicDiseases.matchedSingularQueries).toEqual(['chronic disease']);

    const industrialGases = await search(svc, 'industrial gases');
    expect(industrialGases.datasets.map((d) => d.code)).toEqual(['nrg_ind_gas']);
    expect(industrialGases.matchedSingularQueries).toEqual(['industrial gas']);

    // When both "base" and "basis" match distinct datasets, both appear in order (never "bas").
    const bases = await search(svc, 'bases');
    expect(bases.datasets.map((d) => d.code)).toEqual(['irt_base_m', 'gov_basis_a']);
    expect(bases.matchedSingularQueries).toEqual(['base', 'basis']);

    // False-stem traps: loses/senses/gazes/theses/canoes/oboes never hit LOS, Sens, Gaz, these, Cano, Obo.
    expect(await search(svc, 'loses')).toEqual({ datasets: [], totalMatches: 0 });
    expect(await search(svc, 'gazes')).toEqual({ datasets: [], totalMatches: 0 });
    expect(await search(svc, 'theses')).toEqual({ datasets: [], totalMatches: 0 });
    expect(await search(svc, 'canoes')).toEqual({ datasets: [], totalMatches: 0 });
    expect(await search(svc, 'oboes')).toEqual({ datasets: [], totalMatches: 0 });
    const senses = await search(svc, 'senses');
    expect(senses.datasets.map((d) => d.code)).toEqual(['hlth_cd_prev']);
    expect(senses.matchedSingularQueries).toEqual(['sense']);

    // Greek -ses -> -sis plurals and -oes -> -o plurals plus explicit single-s -es nouns.
    const analyses = await search(svc, 'analyses');
    expect(analyses.datasets.map((d) => d.code)).toEqual(['isoc_eb_bdn2']);
    expect(analyses.matchedSingularQueries).toEqual(['analysis']);

    const diagnoses = await search(svc, 'diagnoses');
    expect(diagnoses.datasets.map((d) => d.code)).toEqual(['hlth_rinpat1_reg', 'hsw_pb5']);
    expect(diagnoses.matchedSingularQueries).toEqual(['diagnosis', 'diagnose']);

    const syntheses = await search(svc, 'syntheses');
    expect(syntheses).toMatchObject({
      totalMatches: 1,
      matchedThroughValues: true,
      matchedSingularQueries: ['synthesis'],
    });
    expect(syntheses.datasets[0]?.code).toBe('isoc_eb_ai');

    const cargoes = await search(svc, 'cargoes');
    expect(cargoes.datasets.map((d) => d.code)).toEqual(['iww_go_atyca']);
    expect(cargoes.matchedSingularQueries).toEqual(['cargo']);

    const zeroes = await search(svc, 'zeroes');
    expect(zeroes.datasets.map((d) => d.code)).toEqual(['hbs_exp_t123b']);
    expect(zeroes.matchedSingularQueries).toEqual(['zero']);

    const statuses = await search(svc, 'statuses');
    expect(statuses.datasets.map((d) => d.code)).toEqual(['crim_hom_soff', 'ef_mp_manleg']);
    expect(statuses.matchedSingularQueries).toEqual(['status']);

    // When two tokens both match dual singulars, each joins its matched forms with "/".
    const dualTwoToc = [
      tocLine('Database by themes', 'data', 'folder'),
      tocLine('    Base diagnosis indicator', 'd1', 'dataset'),
      tocLine('    Basis diagnose indicator', 'd2', 'dataset'),
    ];
    const dualTwoSvc = await serviceWith({ index: await buildIndex() }, dualTwoToc);
    expect((await search(dualTwoSvc, 'bases diagnoses')).matchedSingularQueries).toEqual([
      'base/basis diagnosis/diagnose',
    ]);

    // Mixed singular catalogue word + singular value word ("offences burglaries" / "homicides burglaries").
    const mixedToc = [
      tocLine('Database by themes', 'data', 'folder'),
      tocLine('    Intentional homicide records', 'crim_gen_reg', 'dataset'),
    ];
    const mixedSvc = await serviceWith({ index: await buildIndex() }, mixedToc);
    const mixed = await search(mixedSvc, 'homicides burglaries');
    expect(mixed).toMatchObject({
      totalMatches: 1,
      matchedThroughValues: true,
      matchedSingularQueries: ['homicide burglary'],
    });
    expect(mixed.datasets[0]?.matchedValues).toEqual([
      { dimension: 'iccs', code: 'ICCS0501', label: 'Burglary' },
    ]);

    // 4-letter "uses" drops only -s ("use"), never matching US value labels.
    const chinaUses = await search(svc, 'china uses');
    expect(chinaUses.totalMatches).toBe(0);
    expect(chinaUses.datasets).toEqual([]);

    const energyUses = await search(svc, 'energy uses');
    expect(energyUses.datasets.map((d) => d.code)).toEqual(['nrg_use_sec']);
    expect(energyUses.matchedSingularQueries).toEqual(['energy use']);
  });

  it('produces deterministic matched forms for multi-word plural combinations', async () => {
    const svc = await ready();

    const homicidesRates = await search(svc, 'homicides rates');
    expect(homicidesRates.datasets.map((d) => d.code)).toEqual(['sdg_16_10']);
    expect(homicidesRates.matchedSingularQueries).toEqual(['homicide rate']);

    // Both jvs_q_nace2 ("vacancy rate") and jvs_a_nace2 ("vacancy rates") match.
    const vacanciesRates = await search(svc, 'vacancies rates');
    expect(vacanciesRates.datasets.map((d) => d.code)).toEqual(['jvs_q_nace2', 'jvs_a_nace2']);
    expect(vacanciesRates.matchedSingularQueries).toEqual(['vacancy rate']);

    // When only one of two plural words actually needed its singular across returned rows,
    // the word that matched as typed keeps its typed form.
    const svcOnlyOneNeeded = await serviceWith({ index: await buildIndex() }, [
      tocLine('Database by themes', 'data', 'folder'),
      tocLine('    Job vacancy rates - annual data', 'jvs_a_nace2', 'dataset'),
    ]);
    const onlyVacancySingular = await search(svcOnlyOneNeeded, 'vacancies rates');
    expect(onlyVacancySingular.matchedSingularQueries).toEqual(['vacancy rates']);
  });

  it('keeps negative cases and typed no_match diagnostics isolated from singular marks', async () => {
    const svc = await ready();

    for (const query of ['politics', 'rabies', 'strikes']) {
      expect(await search(svc, query), query).toEqual({ datasets: [], totalMatches: 0 });
    }

    expect(await search(svc, 'asylum seekers')).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['seekers'],
      wordRemovalCounts: [{ word: 'seekers', totalMatches: 1 }],
      valuesSearched: true,
    });

    // Singular "homicide" matches catalogue and "burglary" matches values, but typed marksByToken
    // must remain untouched so failed multi-word queries report typed diagnostics unchanged.
    expect(await search(svc, 'homicides zqxwvplk')).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['homicides', 'zqxwvplk'],
      wordRemovalCounts: [{ word: 'zqxwvplk', totalMatches: 4 }],
      allWordsUnmatched: true,
      valuesSearched: true,
    });
    expect(await search(svc, 'burglaries zqxwvplk')).toEqual({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['burglaries', 'zqxwvplk'],
      wordRemovalCounts: [{ word: 'zqxwvplk', totalMatches: 3 }],
      allWordsUnmatched: true,
      valuesSearched: true,
    });
  });

  it('pages singular-catalogue and singular-value results, preserves Comext append order, and rejects stale cursors', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const index = await buildIndex();
      const svc = await serviceWith({ index });

      // Page 1 -> Page 2 of singular catalogue.
      const p1 = await search(svc, 'house price indexes', 2);
      expect(p1.datasets.map((d) => d.code)).toEqual(['prc_hpi_a', 'prc_hpi_q']);
      expect(p1.totalMatches).toBe(4);
      expect(p1.matchedSingularQueries).toEqual(['house price index']);
      expect(p1.nextCursor).toBeDefined();
      const decodedCat = JSON.parse(Buffer.from(p1.nextCursor ?? '', 'base64url').toString());
      expect(decodedCat.singular).toBe(true);
      expect(decodedCat.valueIndex).toBeUndefined();

      const p2 = await search(svc, 'house price indexes', 2, p1.nextCursor);
      expect(p2.datasets.map((d) => d.code)).toEqual(['prc_hpi_tier1', 'teicp050']);
      expect(p2.totalMatches).toBe(4);
      expect(p2.matchedSingularQueries).toEqual(['house price index']);
      expect(p2.nextCursor).toBeUndefined();

      // Forged cursors (missing singular, singular: false, or unexpected valueIndex) are rejected.
      const { singular: _s, ...withoutSingular } = decodedCat;
      for (const bad of [
        encodeCursor(withoutSingular),
        encodeCursor({ ...withoutSingular, singular: false }),
        encodeCursor({ ...decodedCat, valueIndex: index.loadedAt }),
      ]) {
        await expect(search(svc, 'house price indexes', 2, bad)).rejects.toMatchObject(
          invalidCursor,
        );
      }

      // Comext merge landing mid-walk appends newly merged matches after pre-merge entries.
      const beforeMerge = await search(svc, 'homicides', 2);
      expect(beforeMerge.datasets.map((d) => d.code)).toEqual(['crim_hom_soff', 'crim_hom_vrel']);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const existingCache = (svc as any).cache;
      const mergedEntries = [
        ...existingCache.entries,
        {
          code: 'DS-099999',
          label: 'Homicide detailed trade (Comext)',
          type: 'dataset' as const,
          depth: 1,
          parentIndex: 0,
        },
      ];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (svc as any).cache = {
        entries: mergedEntries,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        codeIndex: (svc as any).buildCodeIndex(mergedEntries),
        loadedAt: existingCache.loadedAt,
      };
      const page2AfterMerge = await search(svc, 'homicides', 2, beforeMerge.nextCursor);
      expect(page2AfterMerge.datasets.map((d) => d.code)).toEqual(['sdg_16_10', 'tps00146']);
      expect(page2AfterMerge.totalMatches).toBe(5);
      const page3AfterMerge = await search(svc, 'homicides', 2, page2AfterMerge.nextCursor);
      expect(page3AfterMerge.datasets.map((d) => d.code)).toEqual(['DS-099999']);
      expect(page3AfterMerge.nextCursor).toBeUndefined();

      // Singular value pagination + invalidation on valueIndex refresh.
      const vp1 = await search(svc, 'burglaries', 2);
      expect(vp1.datasets.map((d) => d.code)).toEqual(['crim_gen_reg', 'met_crim_gen']);
      expect(vp1.matchedThroughValues).toBe(true);
      expect(vp1.matchedSingularQueries).toEqual(['burglary']);
      const vp2 = await search(svc, 'burglaries', 2, vp1.nextCursor);
      expect(vp2.datasets.map((d) => d.code)).toEqual(['crim_gen']);
      expect(vp2.matchedSingularQueries).toEqual(['burglary']);
      expect(vp2.nextCursor).toBeUndefined();

      vi.setSystemTime(Date.now() + 60_000);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (svc as any).valueIndex.index = await buildIndex();
      await expect(search(svc, 'burglaries', 2, vp1.nextCursor)).rejects.toMatchObject(
        invalidCursor,
      );

      // Offset past end on singular catalogue and singular value results returns empty datasets with totalMatches.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const curCache = (svc as any).cache;
      const pastCat = encodeCursor({
        offset: 50,
        limit: 2,
        query: 'house price indexes',
        generation: curCache.loadedAt.getTime(),
        entryCount: curCache.entries.length,
        singular: true,
      });
      expect(await search(svc, 'house price indexes', 2, pastCat)).toEqual({
        datasets: [],
        totalMatches: 4,
        matchedSingularQueries: ['house price index'],
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const freshIndex = (svc as any).valueIndex.index as DimensionValueIndex;
      const pastVal = encodeCursor({
        offset: 50,
        limit: 2,
        query: 'burglaries',
        generation: curCache.loadedAt.getTime(),
        entryCount: curCache.entries.length,
        valueIndex: freshIndex.loadedAt,
        singular: true,
      });
      expect(await search(svc, 'burglaries', 2, pastVal)).toEqual({
        datasets: [],
        totalMatches: 3,
        matchedThroughValues: true,
        matchedSingularQueries: ['burglary'],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a singular-catalogue cursor when a loading value index resolves the typed query, while allowing unaffected walks', async () => {
    const loadingSvc = await serviceWith({ loading: new Promise(() => {}) });
    // While valueIndex is loading, "sports" falls through to singular catalogue ("sport").
    const sportsP1 = await search(loadingSvc, 'sports', 1);
    expect(sportsP1.datasets.map((d) => d.code)).toEqual(['hlth_sport_cat']);
    expect(sportsP1.matchedSingularQueries).toEqual(['sport']);
    expect(sportsP1.nextCursor).toBeUndefined();

    // Seed two singular-catalogue matches so page 1 issues a cursor.
    const twoSportToc = [
      ...TOC,
      tocLine('        Sport participation by age', 'hlth_sport_cat2', 'dataset'),
    ];
    const racingSvc = await serviceWith({ loading: new Promise(() => {}) }, twoSportToc);
    const racingP1 = await search(racingSvc, 'sports', 1);
    expect(racingP1.nextCursor).toBeDefined();
    expect(racingP1.matchedSingularQueries).toEqual(['sport']);

    const homicidesP1 = await search(racingSvc, 'homicides', 2);
    expect(homicidesP1.nextCursor).toBeDefined();
    expect(homicidesP1.matchedSingularQueries).toEqual(['homicide']);

    // Now the value index finishes loading: "sports" resolves via typed value labels (3 matches),
    // invalidating the singular-catalogue cursor, while "homicides" still pages cleanly.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (racingSvc as any).valueIndex = { failures: 0, retryAt: 0, index: await buildIndex() };
    await expect(search(racingSvc, 'sports', 1, racingP1.nextCursor)).rejects.toMatchObject(
      invalidCursor,
    );
    const homicidesP2 = await search(racingSvc, 'homicides', 2, homicidesP1.nextCursor);
    expect(homicidesP2.datasets.map((d) => d.code)).toEqual(['sdg_16_10', 'tps00146']);
  });

  it('runs singular catalogue retry while valueIndex is loading or >10 words, keeping valuesNotSearched on miss', async () => {
    const loadingSvc = await serviceWith({ loading: new Promise(() => {}) });
    const homicides = await search(loadingSvc, 'homicides');
    expect(homicides.totalMatches).toBe(4);
    expect(homicides.matchedSingularQueries).toEqual(['homicide']);
    expect(homicides).not.toHaveProperty('valuesNotSearched');

    expect(await search(loadingSvc, 'burglaries')).toEqual({
      datasets: [],
      totalMatches: 0,
      valuesNotSearched: 'index_unavailable',
    });

    // >10 distinct words still retries catalogue text with singulars.
    const longToc = [
      tocLine('Database by themes', 'data', 'folder'),
      tocLine(
        '    w01 w02 w03 w04 w05 w06 w07 w08 w09 w10 homicide statistics',
        'long_hom',
        'dataset',
      ),
    ];
    const readyLong = await serviceWith({ index: await buildIndex() }, longToc);
    const elevenWordsHit = await search(
      readyLong,
      'w01 w02 w03 w04 w05 w06 w07 w08 w09 w10 homicides',
    );
    expect(elevenWordsHit.datasets.map((d) => d.code)).toEqual(['long_hom']);
    expect(elevenWordsHit.matchedSingularQueries).toEqual([
      'w01 w02 w03 w04 w05 w06 w07 w08 w09 w10 homicide',
    ]);

    const elevenWordsMiss = await search(
      await ready(),
      'w01 w02 w03 w04 w05 w06 w07 w08 w09 w10 burglaries',
    );
    expect(elevenWordsMiss.totalMatches).toBe(0);
    expect(elevenWordsMiss.valuesNotSearched).toBe('too_many_words');
  });

  it('scores singular-aware tiers in searchTierOf with whole-word bounds and punctuation folding', () => {
    const hpiTier = searchTierOf(
      ['house', 'price', 'indexes'],
      new Map([['indexes', ['indexe', 'index']]]),
    );
    expect(hpiTier('house price index - annual data', 'prc_hpi_a')).toBe(0);
    expect(hpiTier('index of house price changes', 'prc_hpi_1')).toBe(1);
    expect(hpiTier('house price developments', 'prc_hpi_2')).toBe(2);
    // Prefix match on a singularized word ("indexation") does not qualify for Tier 0 or Tier 1.
    expect(hpiTier('house price indexation', 'prc_hpi_3')).toBe(2);

    const polTier = searchTierOf(['eu', 'politics'], new Map([['politics', ['politic']]]));
    expect(polTier('eu political parties', 'pol_1')).toBe(2);
    expect(polTier('eu politic review', 'pol_2')).toBe(0);

    const revTier = searchTierOf(
      ['nace', 'rev.', '2', 'indexes'],
      new Map([['indexes', ['indexe', 'index']]]),
    );
    expect(revTier('enterprises by nace rev.2 index', 'sbs_1')).toBe(0);
  });
});

describe('quote/dash/letter folding (#135) and matchedValues cap (#136) in EurostatCatalogueService', () => {
  async function* oneChunk(text: string): AsyncGenerator<string> {
    yield text;
  }

  async function loadedWithIndex(tocLines: string[], metabase: string, codelists: string) {
    const svc = await makeLoadedService(tocLines);
    const index = await buildDimensionValueIndex(oneChunk(metabase), oneChunk(codelists));
    (svc as unknown as { valueIndex: unknown }).valueIndex = { failures: 0, retryAt: 0, index };
    return svc;
  }

  it('preserves punctuated value hits even when the bare query matches a catalogue title', async () => {
    const svc = await loadedWithIndex(
      [
        tocLine('Road freight', 'road', 'folder'),
        tocLine('    Spain trade', 'trade', 'dataset'),
        tocLine('    Spain population', 'population', 'dataset'),
        tocLine('    Japan economy', 'japan1', 'dataset'),
        tocLine('    Japan trade', 'japan2', 'dataset'),
        tocLine('    Japan prices', 'japan3', 'dataset'),
        tocLine('    Freight by region', 'road_go', 'dataset'),
      ],
      'road_go\tgeo\tES_NAL',
      '<m:Structure><s:Codelists><s:Codelist id="GEO"><s:Code id="ES_NAL"><c:Name xml:lang="en">Spain, not allocated</c:Name></s:Code></s:Codelist></s:Codelists></m:Structure>',
    );
    const ctx = createMockContext();
    expect(await svc.search('Spain,', 20, undefined, ctx)).toMatchObject({
      datasets: [{ code: 'road_go', matchedValues: [{ code: 'ES_NAL' }] }],
      matchedThroughValues: true,
    });
    expect(await svc.search('Spain', 20, undefined, ctx)).toMatchObject({
      datasets: [{ code: 'trade' }, { code: 'population' }],
    });
    expect(await svc.search('Spain, not allocated', 20, undefined, ctx)).toMatchObject({
      datasets: [{ code: 'road_go' }],
      matchedThroughValues: true,
    });
    for (const query of ['Spain,', 'Spain, not allocated', 'Spain, Spain,', 'Spain, Spain']) {
      expect(
        (await svc.search(`${query} zzqxx`, 20, undefined, ctx)).wordRemovalCounts,
        query,
      ).toEqual([{ word: 'zzqxx', totalMatches: 1 }]);
    }
    expect((await svc.search('Spain, Japan?', 20, undefined, ctx)).wordRemovalCounts).toEqual([
      { word: 'Spain,', totalMatches: 3 },
      { word: 'Japan?', totalMatches: 1 },
    ]);
    expect((await svc.search('“Spain” Japan?', 20, undefined, ctx)).wordRemovalCounts).toEqual([
      { word: '“Spain”', totalMatches: 3 },
      { word: 'Japan?', totalMatches: 2 },
    ]);
  });

  it('matches quotes, dashes, and ł/ø identically with cursor parity across catalogue and value fallback (#135)', async () => {
    const svc = await loadedWithIndex(
      [
        tocLine('Database by themes', 'data', 'folder'),
        tocLine('    Prices', 'prc', 'folder'),
        tocLine('        HICP - monthly data', 'prc_hicp_m1', 'dataset'),
        tocLine('        HICP - monthly data (index)', 'prc_hicp_m2', 'dataset'),
        tocLine(
          '        EU Blue Card holders’ family members admitted for long-term mobility',
          'migr_resbc34',
          'dataset',
        ),
        tocLine('    Regional', 'reg', 'folder'),
        tocLine('        Regional GDP page 1', 'reg_gdp_1', 'dataset'),
        tocLine('        Regional GDP page 2', 'reg_gdp_2', 'dataset'),
      ],
      ['reg_gdp_1\tgeo\tPL71', 'reg_gdp_2\tgeo\tPL71', 'reg_gdp_1\tgeo\tDK011'].join('\n'),
      [
        '<m:Structure><s:Codelists><s:Codelist id="GEO">',
        '<s:Code id="PL71"><c:Name xml:lang="en">Łódzkie</c:Name></s:Code>',
        '<s:Code id="DK011"><c:Name xml:lang="en">Byen København</c:Name></s:Code>',
        '</s:Codelist></s:Codelists></m:Structure>',
      ].join(''),
    );
    const ctx = createMockContext();

    // En-dash vs ASCII hyphen + cursor parity
    const dashP1 = await svc.search('HICP – monthly data', 1, undefined, ctx);
    const hyphenP1 = await svc.search('HICP - monthly data', 1, undefined, ctx);
    expect(dashP1).toEqual(hyphenP1);
    expect(dashP1.totalMatches).toBe(2);
    expect(dashP1.datasets[0]?.code).toBe('prc_hicp_m1');
    const dashP2 = await svc.search('HICP - monthly data', 1, dashP1.nextCursor, ctx);
    expect(dashP2.datasets[0]?.code).toBe('prc_hicp_m2');

    // Straight apostrophe vs right single curly quote
    const straightQuote = await svc.search(
      "EU Blue Card holders' family members",
      20,
      undefined,
      ctx,
    );
    const curlyQuote = await svc.search('EU Blue Card holders’ family members', 20, undefined, ctx);
    expect(straightQuote).toEqual(curlyQuote);
    expect(straightQuote.datasets.map((d) => d.code)).toEqual(['migr_resbc34']);

    // Plain ASCII vs ł/ø in dimension-value fallback + cursor parity + verbatim labels
    const lodzAscii = await svc.search('lodzkie', 1, undefined, ctx);
    const lodzNative = await svc.search('łódzkie', 1, undefined, ctx);
    expect(lodzAscii).toEqual(lodzNative);
    expect(lodzAscii.datasets[0]).toMatchObject({
      code: 'reg_gdp_1',
      matchedValues: [{ dimension: 'geo', code: 'PL71', label: 'Łódzkie' }],
      matchedValueCount: 1,
    });
    const lodzP2 = await svc.search('łódzkie', 1, lodzAscii.nextCursor, ctx);
    expect(lodzP2.datasets[0]?.code).toBe('reg_gdp_2');

    const cphAscii = await svc.search('kobenhavn', 20, undefined, ctx);
    const cphNative = await svc.search('københavn', 20, undefined, ctx);
    expect(cphAscii).toEqual(cphNative);
    expect(cphAscii.datasets[0]?.matchedValues).toEqual([
      { dimension: 'geo', code: 'DK011', label: 'Byen København' },
    ]);
  });

  it('caps matchedValues at 10 with matchedValueCount on both typed and singular value passes while preserving order and cursors (#136)', async () => {
    const metabaseLines = ['ds_cut\tgeo\tDE', 'ds_uncut\tgeo\tDE'];
    const naceCodes: string[] = [];
    for (let i = 1; i <= 14; i++) {
      const code = `M${String(i).padStart(2, '0')}`;
      metabaseLines.push(`ds_cut\tnace_r2\t${code}`);
      naceCodes.push(
        `<s:Code id="${code}"><c:Name xml:lang="en">Manufacture of widget ${i}</c:Name></s:Code>`,
      );
    }
    metabaseLines.push('ds_cut\tnace_r2\tN78');
    naceCodes.push('<s:Code id="N78"><c:Name xml:lang="en">Employment activity</c:Name></s:Code>');
    metabaseLines.push('ds_uncut\tnace_r2\tM01');
    metabaseLines.push('ds_uncut\tnace_r2\tN78');

    const svc = await loadedWithIndex(
      [
        tocLine('Database by themes', 'data', 'folder'),
        tocLine('    Business', 'bus', 'folder'),
        tocLine('        Structural statistics A', 'ds_cut', 'dataset'),
        tocLine('        Structural statistics B', 'ds_uncut', 'dataset'),
        tocLine('        Plain catalogue title', 'ds_cat', 'dataset'),
      ],
      metabaseLines.join('\n'),
      [
        '<m:Structure><s:Codelists>',
        '<s:Codelist id="GEO"><s:Code id="DE"><c:Name xml:lang="en">Germany</c:Name></s:Code></s:Codelist>',
        `<s:Codelist id="NACE_R2">${naceCodes.join('')}</s:Codelist>`,
        '</s:Codelists></m:Structure>',
      ].join(''),
    );
    const ctx = createMockContext();

    // Catalogue hit omits both matchedValues and matchedValueCount.
    const catHit = await svc.search('plain catalogue', 20, undefined, ctx);
    expect(catHit.datasets[0]).not.toHaveProperty('matchedValues');
    expect(catHit.datasets[0]).not.toHaveProperty('matchedValueCount');

    // Typed value fallback: page 1 (cut row) + page 2 (uncut row) via cursor.
    const typedP1 = await svc.search('manufacture employment germany', 1, undefined, ctx);
    expect(typedP1.totalMatches).toBe(2);
    expect(typedP1.datasets[0]?.code).toBe('ds_cut');
    expect(typedP1.datasets[0]?.matchedValues).toHaveLength(10);
    expect(typedP1.datasets[0]?.matchedValueCount).toBe(16);
    expect(typedP1.datasets[0]?.matchedValues?.map((v) => v.code)).toContain('DE');
    expect(typedP1.datasets[0]?.matchedValues?.map((v) => v.code)).toContain('N78');

    const typedP2 = await svc.search('manufacture employment germany', 1, typedP1.nextCursor, ctx);
    expect(typedP2.datasets[0]?.code).toBe('ds_uncut');
    expect(typedP2.datasets[0]?.matchedValues).toHaveLength(3);
    expect(typedP2.datasets[0]?.matchedValueCount).toBe(3);

    // Singular value fallback ("widgets activities" -> singulars "widget", "activity"): same 10-value cap + rescue + matchedValueCount.
    const singularRes = await svc.search('widgets activities', 20, undefined, ctx);
    expect(singularRes.matchedThroughValues).toBe(true);
    expect(singularRes.matchedSingularQueries).toEqual(['widget activity']);
    expect(singularRes.datasets.map((d) => d.code)).toEqual(['ds_cut', 'ds_uncut']);
    expect(singularRes.datasets[0]?.matchedValues).toHaveLength(10);
    expect(singularRes.datasets[0]?.matchedValueCount).toBe(15);
    expect(singularRes.datasets[0]?.matchedValues?.map((v) => v.code)).toContain('N78');
    expect(singularRes.datasets[1]?.matchedValues).toHaveLength(2);
    expect(singularRes.datasets[1]?.matchedValueCount).toBe(2);
  });
});
