/**
 * @fileoverview Tests for the eurostat_search_datasets tool.
 * @module tests/tools/eurostat-search-datasets.tool.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { validateDefinitions } from '@cyanheads/mcp-ts-core/linter';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eurostatSearchDatasets } from '@/mcp-server/tools/definitions/eurostat-search-datasets.tool.js';
import { buildDimensionValueIndex } from '@/services/eurostat-catalogue/dimension-value-index.js';

// Only the accessor is replaced, so a test can hand the tool the real service class.
vi.mock('@/services/eurostat-catalogue/eurostat-catalogue-service.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@/services/eurostat-catalogue/eurostat-catalogue-service.js')
  >()),
  getEurostatCatalogueService: vi.fn(),
}));

import {
  EurostatCatalogueService,
  getEurostatCatalogueService,
} from '@/services/eurostat-catalogue/eurostat-catalogue-service.js';

const mockDatasets = [
  {
    code: 'nama_10_gdp',
    label: 'GDP and main components',
    type: 'dataset' as const,
    dataStart: '1975',
    dataEnd: '2024',
    lastUpdated: '01.05.2026',
    obsCount: 1_100_000,
    themePath: ['Economy and finance', 'National accounts'],
  },
  {
    code: 'nama_10_a10',
    label: 'National accounts by industry',
    type: 'dataset' as const,
    themePath: ['Economy and finance', 'National accounts'],
  },
];

describe('eurostatSearchDatasets', () => {
  it('accepts oversized positive limits for bounded reads', () => {
    expect(eurostatSearchDatasets.input.parse({ query: 'GDP', limit: 101 }).limit).toBe(101);
  });
  beforeEach(() => {
    vi.mocked(getEurostatCatalogueService).mockReturnValue({
      search: vi.fn().mockResolvedValue({ datasets: mockDatasets, totalMatches: 2 }),
    } as never);
  });

  it('returns matching datasets', async () => {
    const ctx = createMockContext({ errors: eurostatSearchDatasets.errors });
    const input = eurostatSearchDatasets.input.parse({ query: 'GDP' });
    const result = await eurostatSearchDatasets.handler(input, ctx);
    expect(result.datasets).toHaveLength(2);
    expect(result.datasets[0]?.code).toBe('nama_10_gdp');
    // nextStep is unconditional on a successful (non-throwing) search.
    expect(result.nextStep).toBeDefined();
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalMatches).toBe(2);
    expect(enrichment.query).toBe('GDP');
    // No nextCursor from the service → last page, not truncated.
    expect(enrichment.truncated).toBe(false);
    expect(enrichment.nextCursor).toBeUndefined();
  });

  it('clamps the first page, composes notices, and leaves cursor calls unaccounted', async () => {
    const search = vi
      .fn()
      .mockResolvedValue({ datasets: mockDatasets, totalMatches: 2, comextListMissing: true });
    vi.mocked(getEurostatCatalogueService).mockReturnValue({ search } as never);
    const ctx = createMockContext({ errors: eurostatSearchDatasets.errors });
    const log = vi.spyOn(ctx.log, 'info');
    await eurostatSearchDatasets.handler(
      eurostatSearchDatasets.input.parse({ query: 'GDP', limit: 1000 }),
      ctx,
    );
    expect(search).toHaveBeenCalledWith('GDP', 100, undefined, ctx);
    expect(log.mock.calls.filter(([message]) => message === 'Read limit clamped')).toHaveLength(1);
    expect(getEnrichment(ctx).notice).toMatch(
      /limit requested 1000; applied 100.*were not searched/,
    );
    const result = await runToolContract(eurostatSearchDatasets, { query: 'GDP', limit: 1000 });
    expect(result.structuredContent).toMatchObject({
      notice: expect.stringContaining('limit requested 1000; applied 100'),
    });
    expect(result.content.map((b) => ('text' in b ? b.text : '')).join('\n')).toContain(
      'limit requested 1000; applied 100',
    );
    log.mockClear();
    const cursorCtx = createMockContext({ errors: eurostatSearchDatasets.errors });
    const cursorLog = vi.spyOn(cursorCtx.log, 'info');
    await eurostatSearchDatasets.handler(
      eurostatSearchDatasets.input.parse({ query: 'GDP', limit: 1000, cursor: 'CURSOR' }),
      cursorCtx,
    );
    expect(search).toHaveBeenLastCalledWith('GDP', 1000, 'CURSOR', cursorCtx);
    expect(
      cursorLog.mock.calls.filter(([message]) => message === 'Read limit clamped'),
    ).toHaveLength(0);
    expect(getEnrichment(cursorCtx).notice).not.toContain('applied 100');
  });

  it('forwards the cursor and surfaces pagination enrichment', async () => {
    const mockSearch = vi
      .fn()
      .mockResolvedValue({ datasets: mockDatasets, totalMatches: 250, nextCursor: 'CURSOR_2' });
    vi.mocked(getEurostatCatalogueService).mockReturnValue({ search: mockSearch } as never);
    const ctx = createMockContext({ errors: eurostatSearchDatasets.errors });
    const input = eurostatSearchDatasets.input.parse({ query: 'GDP', cursor: 'CURSOR_1' });
    await eurostatSearchDatasets.handler(input, ctx);
    // Cursor and limit (page size) forwarded to the service.
    expect(mockSearch).toHaveBeenCalledWith('GDP', 20, 'CURSOR_1', ctx);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalMatches).toBe(250);
    expect(enrichment.truncated).toBe(true);
    expect(enrichment.nextCursor).toBe('CURSOR_2');
  });

  it('throws no_match when no datasets found', async () => {
    vi.mocked(getEurostatCatalogueService).mockReturnValue({
      search: vi.fn().mockResolvedValue({ datasets: [], totalMatches: 0 }),
    } as never);
    const ctx = createMockContext({ errors: eurostatSearchDatasets.errors });
    const input = eurostatSearchDatasets.input.parse({ query: 'nonexistent_xyz_123' });
    await expect(eurostatSearchDatasets.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_match' },
    });
  });

  it('applies default limit of 20', () => {
    const input = eurostatSearchDatasets.input.parse({ query: 'GDP' });
    expect(input.limit).toBe(20);
  });

  it('advertises an open-world annotation for its live catalogue dependency (#29)', () => {
    expect(eurostatSearchDatasets.annotations?.openWorldHint).toBe(true);
    expect(eurostatSearchDatasets.annotations?.readOnlyHint).toBe(true);
  });

  it('rejects a whitespace-only query at parse time (#24)', () => {
    expect(() => eurostatSearchDatasets.input.parse({ query: '   ' })).toThrow();
    expect(() => eurostatSearchDatasets.input.parse({ query: '\t\n' })).toThrow();
  });

  it('keeps a query with surrounding whitespace around a real term (#24)', () => {
    expect(() => eurostatSearchDatasets.input.parse({ query: '  GDP  ' })).not.toThrow();
  });

  it('surfaces invalid_cursor when the service rejects a mismatched cursor (#28)', async () => {
    vi.mocked(getEurostatCatalogueService).mockReturnValue({
      search: vi.fn().mockRejectedValue(
        Object.assign(new Error('This pagination cursor was issued for a different search'), {
          data: { reason: 'invalid_cursor' },
        }),
      ),
    } as never);
    const ctx = createMockContext({ errors: eurostatSearchDatasets.errors });
    const input = eurostatSearchDatasets.input.parse({ query: 'inflation', cursor: 'STALE' });
    const err = (await Promise.resolve(eurostatSearchDatasets.handler(input, ctx)).catch(
      (e: unknown) => e,
    )) as McpError;
    expect(err).toMatchObject({ data: { reason: 'invalid_cursor' } });
    expect((err.data as { recovery: { hint: string } }).recovery.hint).toContain(
      'without a cursor',
    );
  });

  it.each(['gdp*', 'nace [rev2]', '_foo'])(
    'quotes %s in the invalid_cursor hint as the caller must send it back',
    async (query) => {
      vi.mocked(getEurostatCatalogueService).mockReturnValue({
        search: vi.fn().mockRejectedValue(
          Object.assign(new Error('Unusable pagination cursor.'), {
            data: { reason: 'invalid_cursor' },
          }),
        ),
      } as never);
      const result = await runToolContract(eurostatSearchDatasets, { query, cursor: 'STALE' });
      const hint = `Repeat the search for "${query}" without a cursor, then page using the nextCursor it returns.`;
      expect(
        (result.structuredContent as { error: { data: { recovery: { hint: string } } } }).error.data
          .recovery.hint,
      ).toBe(hint);
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      expect(text).toContain(`Repeat the search for "\`${query}\`" without a cursor`);
    },
  );

  it('formats output with all relevant fields', () => {
    const result = {
      datasets: mockDatasets,
    };
    const blocks = eurostatSearchDatasets.format!(result);
    expect(blocks.some((b) => b.type === 'text')).toBe(true);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('Showing 2 results');
    expect(text).toContain('nama_10_gdp');
    expect(text).toContain('GDP and main components');
    expect(text).toContain('Economy and finance');
    expect(text).toContain('1975');
  });

  it('formats output without optional fields', () => {
    const sparseResult = {
      datasets: [{ code: 'abc', label: 'Test dataset', type: 'table' as const, themePath: [] }],
    };
    const blocks = eurostatSearchDatasets.format!(sparseResult);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('abc');
    expect(text).toContain('Test dataset');
  });

  it('renders the nextStep hint when present', () => {
    const result = {
      datasets: mockDatasets,
      nextStep: 'Pass a "code" value to eurostat_get_dataset_info to inspect dimensions.',
    };
    const blocks = eurostatSearchDatasets.format!(result);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('Next step');
    expect(text).toContain('eurostat_get_dataset_info');
  });
});

/**
 * The partial-catalogue disclosures (#63) and the blocking-word counts (#69), read through
 * the production result: structuredContent, content[], and the error envelope's hint.
 */
describe('eurostatSearchDatasets — disclosures and the no_match hint', () => {
  type Found = Record<string, unknown>;
  const serve = (found: Found) =>
    vi.mocked(getEurostatCatalogueService).mockReturnValue({
      search: vi.fn().mockResolvedValue(found),
    } as never);
  const run = (query: string) => runToolContract(eurostatSearchDatasets, { query });
  const textOf = (result: Awaited<ReturnType<typeof run>>) =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
  const hintOf = (result: Awaited<ReturnType<typeof run>>) =>
    (result.structuredContent as { error: { data: { recovery: { hint: string } } } }).error.data
      .recovery.hint;

  const BROADER =
    'Try a broader term or use eurostat_browse_themes to explore themes without text search.';
  const COUNTS = [
    { word: 'rates', totalMatches: 7 },
    { word: 'sex', totalMatches: 3 },
    { word: 'annual', totalMatches: 4 },
  ];
  const LOADED_AT = '2026-10-14T23:35:00.000Z';

  it('keeps the healthy success free of disclosure fields (characterization)', async () => {
    serve({ datasets: mockDatasets, totalMatches: 2 });
    const result = await run('GDP');
    expect(Object.keys(result.structuredContent ?? {}).sort()).toEqual([
      'datasets',
      'nextStep',
      'query',
      'totalMatches',
      'truncated',
    ]);
    expect(textOf(result)).not.toMatch(/Comext|refreshed/);
  });

  it('keeps the healthy no-match hint byte for byte (characterization)', async () => {
    serve({ datasets: [], totalMatches: 0 });
    expect(hintOf(await run('zebra crossings'))).toBe(BROADER);
  });

  it('discloses an unmerged Comext list on structuredContent and content[]', async () => {
    serve({ datasets: mockDatasets, totalMatches: 2, comextListMissing: true });
    const result = await run('GDP');
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.comextListMissing).toBe(true);
    expect(structured.totalMatches).toBe(2);
    expect(structured).not.toHaveProperty('catalogueLoadedAt');
    const notice = structured.notice as string;
    expect(notice).toContain('DS-* collections (detailed trade and PRODCOM) were not searched');
    expect(notice).toContain('retried about once a minute');
    expect(notice).toContain('eurostat_get_dataset_info reads a DS-* code directly');
    expect(textOf(result)).toContain(notice);
    expect(textOf(result)).toContain('comextListMissing');
  });

  it('discloses a catalogue a failed refresh could not replace, with its load time', async () => {
    serve({ datasets: mockDatasets, totalMatches: 2, catalogueLoadedAt: LOADED_AT });
    const result = await run('GDP');
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.catalogueLoadedAt).toBe(LOADED_AT);
    expect(structured).not.toHaveProperty('comextListMissing');
    expect(structured.notice).toContain(`could not be refreshed`);
    expect(structured.notice).toContain(LOADED_AT);
    expect(textOf(result)).toContain(structured.notice as string);
  });

  it('writes one notice carrying both sentences when both apply', async () => {
    serve({
      datasets: mockDatasets,
      totalMatches: 2,
      comextListMissing: true,
      catalogueLoadedAt: LOADED_AT,
    });
    const structured = (await run('GDP')).structuredContent as Record<string, unknown>;
    expect(structured.notice).toMatch(/were not searched.*could not be refreshed/s);
  });

  it('names each blocking word with its count instead of the broaden hint', async () => {
    serve({ datasets: [], totalMatches: 0, wordRemovalCounts: COUNTS });
    const result = await run('unemployment rates by sex age annual data');
    const hint = hintOf(result);
    expect(hint).toBe(
      'Without "rates": 7 matches. Without "sex": 3 matches. Without "annual": 4 matches. Search again without one of those words to see its matches.',
    );
    expect(textOf(result)).toContain('Without "rates": 7 matches');
  });

  it('says "1 match" for a single rescued dataset', async () => {
    serve({
      datasets: [],
      totalMatches: 0,
      wordRemovalCounts: [{ word: 'Rev.9', totalMatches: 1 }],
    });
    expect(hintOf(await run('NACE Rev.9'))).toContain('Without "Rev.9": 1 match.');
  });

  const COMEXT_UNSEARCHED =
    'The Comext dataflow list could not be loaded, so the DS-* collections (detailed trade and PRODCOM) were not searched; the merge is retried about once a minute. eurostat_get_dataset_info reads a DS-* code directly.';
  const COUNTED =
    'Without "rates": 7 matches. Without "sex": 3 matches. Without "annual": 4 matches. Search again without one of those words to see its matches.';

  it('leads with the Comext disclosure, then the counts, and drops the broaden hint', async () => {
    serve({ datasets: [], totalMatches: 0, comextListMissing: true, wordRemovalCounts: COUNTS });
    const hint = hintOf(await run('unemployment rates by sex age annual data'));
    expect(hint).toBe(`${COMEXT_UNSEARCHED} ${COUNTED}`);
  });

  it('keeps the broaden hint after the Comext disclosure when no count applies', async () => {
    serve({ datasets: [], totalMatches: 0, comextListMissing: true });
    const result = await run('prodcom');
    expect(hintOf(result)).toMatch(
      /^The Comext dataflow list could not be loaded, so the DS-\* collections \(detailed trade and PRODCOM\) were not searched;.* Try a broader term/s,
    );
    expect((result.structuredContent as { error: { message: string } }).error.message).toBe(
      'No datasets matched "prodcom".',
    );
  });

  it('names a DS-* code it could not check while the Comext list is unmerged', async () => {
    serve({
      datasets: [],
      totalMatches: 0,
      undisseminatedCodes: ['DS-045409'],
      comextListMissing: true,
    });
    const hint = hintOf(await run('DS-045409'));
    expect(hint).toContain('DS-045409 could not be checked against it');
    expect(hint).toContain('Call eurostat_get_dataset_info with the code');
    expect(hint).not.toContain('broader term');
  });

  it('follows the not-disseminated sentence with the counts when both apply', async () => {
    serve({
      datasets: [],
      totalMatches: 0,
      undisseminatedCodes: ['DS-056120'],
      wordRemovalCounts: [{ word: 'DS-056120', totalMatches: 4 }],
    });
    const hint = hintOf(await run('DS-056120 prodcom'));
    expect(hint).toMatch(
      /^Broadening will not find DS-056120: .* Without "DS-056120": 4 matches\./s,
    );
  });

  const STALE = `The catalogue could not be refreshed, so this search ran against the copy loaded at ${LOADED_AT}; datasets Eurostat added or changed since then were not searched.`;

  it('discloses a stale catalogue on no_match, ahead of the broaden hint', async () => {
    serve({ datasets: [], totalMatches: 0, catalogueLoadedAt: LOADED_AT });
    const result = await run('zebra crossings');
    expect(hintOf(result)).toBe(`${STALE} ${BROADER}`);
    expect(textOf(result)).toContain(STALE);
  });

  it('orders Comext, then staleness, then the counts, with no broaden hint', async () => {
    serve({
      datasets: [],
      totalMatches: 0,
      comextListMissing: true,
      catalogueLoadedAt: LOADED_AT,
      wordRemovalCounts: COUNTS,
    });
    const hint = hintOf(await run('unemployment rates by sex age annual data'));
    expect(hint).toBe(`${COMEXT_UNSEARCHED} ${STALE} ${COUNTED}`);
  });

  it('follows the not-disseminated sentence with the stale disclosure', async () => {
    serve({
      datasets: [],
      totalMatches: 0,
      undisseminatedCodes: ['DS-056120'],
      catalogueLoadedAt: LOADED_AT,
    });
    const hint = hintOf(await run('DS-056120'));
    expect(hint).toMatch(/^Broadening will not find DS-056120: /);
    expect(hint.endsWith(STALE)).toBe(true);
  });

  // The words no dataset carries, named when no single removal finds matches (#92).
  const NOT_DISSEMINATED =
    'Broadening will not find DS-056120: a collection on neither list is not disseminated. Search for its subject instead — "prodcom" or "CN8", for example — to find the DS-* collections Eurostat does disseminate.';

  it.each([
    [
      'tourism overnight stays',
      ['overnight', 'stays'],
      '"overnight" and "stays" match no dataset label, theme breadcrumb, or code. Search again without them.',
    ],
    [
      'tourism unemployment overnight',
      ['overnight'],
      '"overnight" matches no dataset label, theme breadcrumb, or code. Search again without it.',
    ],
    [
      'tourism vending overnight stays guests',
      ['vending', 'overnight', 'stays', 'guests'],
      '"vending", "overnight", "stays" and "guests" match no dataset label, theme breadcrumb, or code. Search again without them.',
    ],
  ])(
    'names the dead words of "%s" in place of the broaden hint',
    async (query, unmatchedWords, expected) => {
      serve({ datasets: [], totalMatches: 0, unmatchedWords });
      const result = await run(query);
      expect(hintOf(result)).toBe(expected);
      expect(textOf(result)).toContain(`Recovery: ${expected}`);
      expect((result.structuredContent as { error: { message: string } }).error.message).toBe(
        `No datasets matched "${query}".`,
      );
    },
  );

  it('follows the dead words with the broaden hint when every word is dead', async () => {
    serve({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['overnight', 'stays'],
      allWordsUnmatched: true,
    });
    expect(hintOf(await run('overnight stays'))).toBe(
      `"overnight" and "stays" match no dataset label, theme breadcrumb, or code. ${BROADER}`,
    );
  });

  it('names the dead words after the not-disseminated sentence, the code included', async () => {
    serve({
      datasets: [],
      totalMatches: 0,
      undisseminatedCodes: ['DS-056120'],
      unmatchedWords: ['DS-056120', 'overnight'],
    });
    expect(hintOf(await run('DS-056120 overnight prodcom'))).toBe(
      `${NOT_DISSEMINATED} "DS-056120" and "overnight" match no dataset label, theme breadcrumb, or code. Search again without them.`,
    );
  });

  it('adds no broaden hint after a not-disseminated code when every word is dead', async () => {
    serve({
      datasets: [],
      totalMatches: 0,
      undisseminatedCodes: ['DS-056120'],
      unmatchedWords: ['DS-056120', 'overnight'],
      allWordsUnmatched: true,
    });
    expect(hintOf(await run('DS-056120 overnight'))).toBe(
      `${NOT_DISSEMINATED} "DS-056120" and "overnight" match no dataset label, theme breadcrumb, or code.`,
    );
  });

  it('puts the dead words after the stale disclosure, in the counts’ slot', async () => {
    serve({
      datasets: [],
      totalMatches: 0,
      catalogueLoadedAt: LOADED_AT,
      unmatchedWords: ['overnight'],
    });
    expect(hintOf(await run('tourism unemployment overnight'))).toBe(
      `${STALE} "overnight" matches no dataset label, theme breadcrumb, or code. Search again without it.`,
    );
  });

  it('keeps the removal count, not the dead-word sentence, when both apply', async () => {
    serve({
      datasets: [],
      totalMatches: 0,
      unmatchedWords: ['Overnight'],
      wordRemovalCounts: [{ word: 'Overnight', totalMatches: 168 }],
    });
    expect(hintOf(await run('Overnight overnight tourism'))).toBe(
      'Without "Overnight": 168 matches. Search again without one of those words to see its matches.',
    );
  });

  it('names no dead word while the Comext list is unmerged', async () => {
    serve({
      datasets: [],
      totalMatches: 0,
      comextListMissing: true,
      unmatchedWords: ['prodcom', 'cn8'],
      allWordsUnmatched: true,
    });
    expect(hintOf(await run('prodcom cn8'))).toBe(`${COMEXT_UNSEARCHED} ${BROADER}`);
  });
});

/**
 * The stale-catalogue disclosure on a no_match (#63), raised by the real catalogue
 * service over the recorded 2026-10-14 TOC excerpt: its copy is past the TTL and
 * the refresh fails, so the expired copy answers.
 */
describe('eurostatSearchDatasets — no_match from a catalogue a failed refresh holds in service', () => {
  const excerpt = readFileSync(
    new URL('../fixtures/toc-2026-10-14-excerpt.tsv', import.meta.url),
    'utf8',
  );
  const hintOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (
      result.structuredContent as {
        error: { data: { reason: string; recovery: { hint: string } } };
      }
    ).error.data;
  const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('\n');

  /** A service holding the excerpt loaded 13 hours ago, whose refresh fails; `merged` false leaves Comext unmerged. */
  function serveStale(merged = true): string {
    const service = new EurostatCatalogueService({} as never, {} as never);
    const internals = service as unknown as {
      buildCache(entries: unknown, flows: unknown[] | undefined, loadedAt: Date): unknown;
      cache: unknown;
      fetchAndParseToc(): Promise<unknown>;
      parseToc(text: string): unknown;
    };
    const loadedAt = new Date(Date.now() - 13 * 60 * 60 * 1000);
    internals.cache = internals.buildCache(
      internals.parseToc(excerpt),
      merged ? [] : undefined,
      loadedAt,
    );
    vi.spyOn(internals, 'fetchAndParseToc').mockRejectedValue(new Error('Eurostat unreachable'));
    vi.mocked(getEurostatCatalogueService).mockReturnValue(service);
    return loadedAt.toISOString();
  }
  const stale = (loadedAt: string) =>
    `The catalogue could not be refreshed, so this search ran against the copy loaded at ${loadedAt}; datasets Eurostat added or changed since then were not searched.`;

  it('carries the stale sentence, then the dead words and the broaden hint when every word is dead', async () => {
    const loadedAt = serveStale();
    const result = await runToolContract(eurostatSearchDatasets, { query: 'zebra crossings' });
    expect(result.isError).toBe(true);
    expect(hintOf(result)).toMatchObject({
      reason: 'no_match',
      recovery: {
        hint: `${stale(loadedAt)} "zebra" and "crossings" match no dataset label, theme breadcrumb, or code. Try a broader term or use eurostat_browse_themes to explore themes without text search.`,
      },
    });
    expect(textOf(result)).toContain(stale(loadedAt));
  });

  it('puts the stale sentence between the Comext disclosure and the blocking-word counts', async () => {
    const loadedAt = serveStale(false);
    const result = await runToolContract(eurostatSearchDatasets, {
      query: 'unemployment rates by sex age annual data',
    });
    const { hint } = hintOf(result).recovery;
    expect(hint).toMatch(/^The Comext dataflow list could not be loaded/);
    expect(hint).toContain(
      `were not searched; the merge is retried about once a minute. eurostat_get_dataset_info reads a DS-* code directly. ${stale(loadedAt)} Without "rates": 7 matches. Without "sex": 3 matches. Without "annual": 4 matches. Search again without one of those words to see its matches.`,
    );
    expect(hint).not.toContain('broader term');
  });
});

/** The tier order (#101) on both surfaces, from the real service over the 2026-10-14 TOC excerpt. */
describe('eurostatSearchDatasets — tier order on structuredContent and content[]', () => {
  it('lists the label phrase first and the breadcrumb-only match last on both surfaces', async () => {
    const service = new EurostatCatalogueService({} as never, {} as never);
    const internals = service as unknown as {
      buildCache(entries: unknown, flows: unknown[], loadedAt: Date): unknown;
      cache: unknown;
      parseToc(text: string): unknown;
    };
    internals.cache = internals.buildCache(
      internals.parseToc(
        readFileSync(new URL('../fixtures/toc-2026-10-14-excerpt.tsv', import.meta.url), 'utf8'),
      ),
      [],
      new Date(),
    );
    vi.mocked(getEurostatCatalogueService).mockReturnValue(service);
    const result = await runToolContract(eurostatSearchDatasets, {
      query: 'Enterprise statistics by size class and NACE Rev.2 activity',
    });
    // sbs_ovw_smc carries "statistics" only in its breadcrumb; TOC order lists it second.
    const tiered = ['sbs_sc_ovw', 'egr_mne_n2sc', 'egr_mne_empw', 'sbs_ovw_smc'];
    expect(
      (result.structuredContent as { datasets: Array<{ code: string }> }).datasets.map(
        (d) => d.code,
      ),
    ).toEqual(tiered);
    const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
    expect([...text.matchAll(/\*\*Code:\*\* (\S+)/g)].map((m) => m[1])).toEqual(tiered);
  });
});

/** A cold start against a catalogue host that is down: no copy to fall back on (#71). */
describe('eurostatSearchDatasets — an unavailable catalogue host on a cold start (#71)', () => {
  /** Search through a fresh real service over a stubbed `fetch`, past the TOC's retry backoff. */
  async function searchColdStart(fetchImpl: () => Promise<Response>) {
    vi.mocked(getEurostatCatalogueService).mockReturnValue(
      new EurostatCatalogueService({} as never, {} as never),
    );
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(fetchImpl));
    try {
      const pending = runToolContract(eurostatSearchDatasets, { query: 'gdp' });
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await pending;
      const error = (
        result.structuredContent as { error: { code: number; data: Record<string, unknown> } }
      ).error;
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      return { error, text };
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  }

  it('fails a TOC answering 503 on every attempt as a retryable upstream_fault on both surfaces', async () => {
    const { error, text } = await searchColdStart(
      async () => new Response('Service Unavailable', { status: 503, statusText: 'Unavailable' }),
    );
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'upstream_fault', retryable: true });
    const hint = (error.data.recovery as { hint: string }).hint;
    expect(hint).toContain('HTTP 503');
    expect(hint).toMatch(/retry in a few minutes/i);
    expect(text).toContain(`Recovery: ${hint}`);
    expect(text).toContain('reason upstream_fault · retryable');
  });

  it('fails an unreachable host the same way', async () => {
    const { error, text } = await searchColdStart(async () => {
      throw new TypeError('fetch failed');
    });
    expect(error.data).toMatchObject({ reason: 'upstream_fault', retryable: true });
    expect((error.data.recovery as { hint: string }).hint).toContain('could not be reached');
    expect(text).toContain('reason upstream_fault · retryable');
  });

  it('fails a TOC answering 501 on its first attempt as a non-retryable upstream_fault (#94)', async () => {
    const tocReads: string[] = [];
    const { error, text } = await searchColdStart(async (input?: unknown) => {
      const { pathname } = new URL(String(input));
      if (pathname.includes('/catalogue/toc/')) tocReads.push(pathname);
      return new Response('Not Implemented', { status: 501, statusText: 'Not Implemented' });
    });
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    const hint =
      "Retry in a few minutes: the catalogue load failed on Eurostat's side and runs again on the next call.";
    expect(error.data).toMatchObject({
      reason: 'upstream_fault',
      status: 501,
      retryable: false,
      recovery: { hint },
    });
    expect(text).toContain(
      "Eurostat's catalogue endpoint answered HTTP 501 to the table-of-contents read.",
    );
    expect(text).toContain(`Recovery: ${hint}`);
    expect(text).toContain('reason upstream_fault · not retryable');
    expect(tocReads).toHaveLength(1);
  });

  it('fails a TOC answering 404 as a non-retryable upstream_fault, since its URL carries no caller input', async () => {
    const { error, text } = await searchColdStart(
      async () => new Response('Not Found', { status: 404, statusText: 'Not Found' }),
    );
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'upstream_fault', status: 404, retryable: false });
    expect(text).toContain(
      "Eurostat's catalogue endpoint answered HTTP 404 to the table-of-contents read.",
    );
    expect(text).toContain('reason upstream_fault · not retryable');
  });

  it.each([
    [408, 'Request Timeout'],
    [429, 'Too Many Requests'],
  ])(
    'fails a TOC answering %i on every attempt as a retryable upstream_fault on both surfaces',
    async (status, statusText) => {
      const tocReads: string[] = [];
      const { error, text } = await searchColdStart(async (input?: unknown) => {
        const { pathname } = new URL(String(input));
        if (pathname.includes('/catalogue/toc/')) tocReads.push(pathname);
        return new Response(statusText, { status, statusText });
      });
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({ reason: 'upstream_fault', retryable: true });
      const hint = (error.data.recovery as { hint: string }).hint;
      expect(hint).toContain(`HTTP ${status} on every attempt`);
      expect(hint).toMatch(/retry in a few minutes/i);
      expect(text).toContain(
        `Eurostat's catalogue endpoint answered HTTP ${status} to the table-of-contents read.`,
      );
      expect(text).toContain(`Recovery: ${hint}`);
      expect(text).toContain('reason upstream_fault · retryable');
      // Retried like any transient answer: the first attempt and three more.
      expect(tocReads).toHaveLength(4);
    },
  );

  it('describes the 501 refusal in the upstream_fault contract (#94)', () => {
    const when = eurostatSearchDatasets.errors?.find(
      ({ reason }) => reason === 'upstream_fault',
    )?.when;
    expect(when).toBe(
      "No catalogue was loaded yet and Eurostat's table of contents could not be read: marked retryable after a timeout, rate limit, server error or unreachable host on every retry, not after a refusal Eurostat would repeat. Once a catalogue is loaded, a failed refresh serves that copy instead.",
    );
  });
});

/** Results found through dimension value labels, and what a zero-match hint adds about them (#103). */
describe('eurostatSearchDatasets — dimension value labels (#103)', () => {
  type Found = Record<string, unknown>;
  type Result = Awaited<ReturnType<typeof runToolContract>>;
  const serve = (found: Found) =>
    vi.mocked(getEurostatCatalogueService).mockReturnValue({
      search: vi.fn().mockResolvedValue(found),
    } as never);
  const run = (query: string) => runToolContract(eurostatSearchDatasets, { query });
  const textOf = (result: Result) =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
  const errorOf = (result: Result) =>
    (
      result.structuredContent as {
        error: { message: string; data: { recovery: { hint: string } } };
      }
    ).error;

  const PHARM = { dimension: 'med_spec', code: 'PHARM', label: 'Pharmacists' };
  /** A label holding Markdown syntax, which content[] must read back as written. */
  const MARKED = { dimension: 'coicop18', code: 'CP_X', label: 'Fees *excl.* VAT_rate [2015=100]' };
  const valueRows = [
    {
      code: 'hlth_rs_prs2',
      label: 'Health personnel',
      type: 'dataset' as const,
      themePath: ['Database by themes', 'Health care resources'],
      matchedValues: [PHARM, MARKED],
    },
  ];

  const THROUGH_VALUES =
    'No dataset label, theme breadcrumb, or code holds every word of the query, so these datasets were found by also matching the words they lack at the start of a word in the English labels of their dimension values. Each row\'s matchedValues names those values; a value\'s code filters its dimension in eurostat_query_dataset, as in filters `{"med_spec": ["PHARM"]}`.';
  const COMEXT_UNSEARCHED =
    'The Comext dataflow list could not be loaded, so the DS-* collections (detailed trade and PRODCOM) were not searched; the merge is retried about once a minute. eurostat_get_dataset_info reads a DS-* code directly.';
  const BROADER =
    'Try a broader term or use eurostat_browse_themes to explore themes without text search.';
  const INDEX_UNAVAILABLE =
    'Dimension value labels were not searched because their index has not loaded yet; it loads in the background, so the same search may later find datasets through them.';
  const TOO_MANY_WORDS =
    'Dimension value labels were not searched because the query has more than 10 distinct words; a query of 10 or fewer is also matched against them.';
  const PARTIAL =
    'Only the first 32 distinct words of the query were checked for words no dataset carries.';
  const COUNTED =
    'Without "rates": 7 matches. Search again without one of those words to see its matches.';

  it('carries matchedValues on both surfaces: codes as code spans, labels escaped', async () => {
    serve({ datasets: valueRows, totalMatches: 1, matchedThroughValues: true });
    const result = await run('pharmacists');
    const structured = result.structuredContent as { datasets: Array<Record<string, unknown>> };
    expect(structured.datasets[0]?.matchedValues).toEqual([PHARM, MARKED]);
    expect(textOf(result)).toContain(
      `**Matched values:** \`med_spec=PHARM\` Pharmacists; \`coicop18=CP_X\` ${escapeMarkdownInline(MARKED.label)}`,
    );
    expect(textOf(result)).not.toContain(MARKED.label);
  });

  it('says the results came through dimension values, in the one notice beside the other disclosures', async () => {
    serve({ datasets: valueRows, totalMatches: 1, matchedThroughValues: true });
    const alone = (await run('pharmacists')).structuredContent as Record<string, unknown>;
    expect(alone.notice).toBe(THROUGH_VALUES);

    const loadedAt = '2026-10-14T23:35:00.000Z';
    serve({
      datasets: valueRows,
      totalMatches: 1,
      matchedThroughValues: true,
      comextListMissing: true,
      catalogueLoadedAt: loadedAt,
    });
    const result = await run('pharmacists');
    const notice = (result.structuredContent as Record<string, unknown>).notice as string;
    expect(notice).toBe(
      `${THROUGH_VALUES} ${COMEXT_UNSEARCHED} The catalogue could not be refreshed, so these results come from the copy loaded at ${loadedAt}; datasets Eurostat added or changed since then are not reflected.`,
    );
    expect(textOf(result)).toContain(notice.split('`')[0] as string);
  });

  it('renders no matched-values line for a row the catalogue text matched', () => {
    const text = eurostatSearchDatasets.format!({ datasets: mockDatasets })
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    expect(text).not.toContain('Matched values');
  });

  it.each<[string, Found]>([
    ['zebra crossings', {}],
    ['unemployment rates', { wordRemovalCounts: [{ word: 'rates', totalMatches: 7 }] }],
    ['tourism overnight', { unmatchedWords: ['overnight'] }],
    ['overnight stays', { unmatchedWords: ['overnight', 'stays'], allWordsUnmatched: true }],
    ['prodcom cn8', { comextListMissing: true, unmatchedWords: ['prodcom', 'cn8'] }],
    ['DS-056120', { undisseminatedCodes: ['DS-056120'] }],
  ])(
    'differs from the zero-match error for "%s" by the not-searched sentence alone while the index is unavailable',
    async (query, found) => {
      serve({ datasets: [], totalMatches: 0, ...found });
      const today = await run(query);
      serve({ datasets: [], totalMatches: 0, ...found, valuesNotSearched: 'index_unavailable' });
      const unsearched = await run(query);
      const hint = errorOf(today).data.recovery.hint;
      expect(errorOf(unsearched).message).toBe(errorOf(today).message);
      expect(errorOf(unsearched).data.recovery.hint).toBe(`${hint} ${INDEX_UNAVAILABLE}`);
      // content[] renders the hint escaped; the sentence holds no Markdown syntax.
      const line = `Recovery: ${escapeMarkdownInline(hint)}`;
      expect(textOf(today)).toContain(line);
      expect(textOf(unsearched)).toBe(textOf(today).replace(line, `${line} ${INDEX_UNAVAILABLE}`));
    },
  );

  it('says a query of more than 10 distinct words was not matched against value labels', async () => {
    serve({
      datasets: [],
      totalMatches: 0,
      wordRemovalCounts: [{ word: 'rates', totalMatches: 7 }],
      valuesNotSearched: 'too_many_words',
    });
    const result = await run('a b c d e f g h i j rates');
    expect(errorOf(result).data.recovery.hint).toBe(`${COUNTED} ${TOO_MANY_WORDS}`);
    expect(textOf(result)).toContain(`Recovery: ${COUNTED} ${TOO_MANY_WORDS}`);
  });

  it.each<[string, Found, string]>([
    [
      'after the dead words, before the advice to drop them',
      { unmatchedWords: ['zq1'] },
      `"zq1" matches no dataset label, theme breadcrumb, or code. ${PARTIAL} Search again without it.`,
    ],
    ['before the broaden hint when no word is named', {}, `${PARTIAL} ${BROADER}`],
    [
      'nowhere when a removal count applies',
      { wordRemovalCounts: [{ word: 'rates', totalMatches: 7 }] },
      COUNTED,
    ],
    [
      'nowhere while the Comext list is unmerged',
      { comextListMissing: true },
      `${COMEXT_UNSEARCHED} ${BROADER}`,
    ],
  ])(
    'says only the first 32 distinct words were checked for dead words %s',
    async (_, found, hint) => {
      serve({ datasets: [], totalMatches: 0, ...found, unmatchedWordsPartial: true });
      expect(errorOf(await run('zq1 zq2')).data.recovery.hint).toBe(hint);
    },
  );

  /** The real service over two TOC datasets, its index slot holding `slot`. */
  async function realService(slot: Record<string, unknown>) {
    const service = new EurostatCatalogueService({} as never, {} as never);
    const internals = service as unknown as {
      buildCache(entries: unknown, flows: unknown[], loadedAt: Date): unknown;
      cache: unknown;
      parseToc(text: string): unknown;
      valueIndex: unknown;
    };
    const row = (title: string, code: string, type: string) =>
      [`"${title}"`, `"${code}"`, `"${type}"`, '""', '""', '""', '""'].join('\t');
    internals.cache = internals.buildCache(
      internals.parseToc(
        [
          '"title"\t"code"\t"type"\t"last update of data"\t"last table structure change"\t"data start"\t"data end"\t"values"',
          row('Database by themes', 'data', 'folder'),
          row('    Health care resources', 'hlth_res', 'folder'),
          row('        Health graduates', 'hlth_rs_grd2', 'dataset'),
          row('        Health personnel', 'hlth_rs_prs2', 'dataset'),
        ].join('\n'),
      ),
      [],
      new Date(),
    );
    internals.valueIndex = { failures: 0, retryAt: 0, ...slot };
    vi.mocked(getEurostatCatalogueService).mockReturnValue(service);
  }

  async function* oneChunk(text: string): AsyncGenerator<string> {
    yield text;
  }

  it('finds hlth_rs_prs2 for "pharmacists" through the real service, on both surfaces', async () => {
    const index = await buildDimensionValueIndex(
      oneChunk(
        [
          'hlth_rs_grd2\tmed_spec\tDENT',
          'hlth_rs_prs2\tmed_spec\tPHARM',
          'hlth_rs_prs2\tmed_spec\tPHYSIO',
        ].join('\n'),
      ),
      oneChunk(
        '<?xml version="1.0" encoding="UTF-8"?><m:Structure><m:Structures><s:Codelists><s:Codelist id="MED_SPEC"><s:Code id="DENT"><c:Name xml:lang="en">Dentists</c:Name></s:Code><s:Code id="PHARM"><c:Name xml:lang="en">Pharmacists</c:Name></s:Code><s:Code id="PHYSIO"><c:Name xml:lang="en">Physiotherapists</c:Name></s:Code></s:Codelist></s:Codelists></m:Structures></m:Structure>',
      ),
    );
    await realService({ index });
    const result = await run('pharmacists');
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      datasets: Array<{ code: string; matchedValues?: unknown[] }>;
      notice: string;
      totalMatches: number;
    };
    expect(structured.datasets.map((d) => [d.code, d.matchedValues])).toEqual([
      ['hlth_rs_prs2', [PHARM]],
    ]);
    expect(structured).toMatchObject({ totalMatches: 1, notice: THROUGH_VALUES });
    expect(textOf(result)).toContain('**Code:** hlth_rs_prs2');
    expect(textOf(result)).toContain('**Matched values:** `med_spec=PHARM` Pharmacists');
  });

  it('adds the not-searched sentence to a real zero-match while the index loads', async () => {
    await realService({ loading: new Promise(() => {}) });
    const result = await run('pharmacists');
    expect(errorOf(result)).toMatchObject({
      message: 'No datasets matched "pharmacists".',
      data: { reason: 'no_match', recovery: { hint: `${BROADER} ${INDEX_UNAVAILABLE}` } },
    });
    expect(textOf(result)).toContain(`Recovery: ${BROADER} ${INDEX_UNAVAILABLE}`);
  });

  it('keeps the published label and caller spelling on both surfaces of accent-insensitive search', async () => {
    const index = await buildDimensionValueIndex(
      oneChunk('hlth_rs_grd2\tgeo\tCH04\nhlth_rs_prs2\tgeo\tCH04'),
      oneChunk(
        '<m:Structure><m:Structures><s:Codelists><s:Codelist id="GEO"><s:Code id="CH04"><c:Name xml:lang="en">Zürich</c:Name></s:Code></s:Codelist></s:Codelists></m:Structures></m:Structure>',
      ),
    );
    await realService({ index });
    const first = await runToolContract(eurostatSearchDatasets, { query: 'Zurich', limit: 1 });
    expect(first.structuredContent).toMatchObject({
      query: 'Zurich',
      totalMatches: 2,
      datasets: [
        {
          code: 'hlth_rs_grd2',
          matchedValues: [{ code: 'CH04', dimension: 'geo', label: 'Zürich' }],
        },
      ],
      nextCursor: expect.any(String),
    });
    expect(textOf(first)).toContain('**Matched values:** `geo=CH04` Zürich');
    const { nextCursor } = first.structuredContent as { nextCursor: string };
    const second = await runToolContract(eurostatSearchDatasets, {
      query: 'Zürich',
      cursor: nextCursor,
    });
    expect(second.structuredContent).toMatchObject({
      query: 'Zürich',
      datasets: [{ code: 'hlth_rs_prs2' }],
    });
    expect(second.structuredContent).not.toHaveProperty('nextCursor');
    expect(textOf(second)).toContain('**Matched values:** `geo=CH04` Zürich');

    const miss = await run('Heálth Zébrazq');
    const hint =
      'Without "Zébrazq": 2 matches. Search again without one of those words to see its matches.';
    expect(errorOf(miss).data).toMatchObject({ reason: 'no_match', recovery: { hint } });
    expect(textOf(miss)).toContain(`Recovery: ${hint}`);
  });

  it.each<[string, Found, string]>([
    [
      'HICP flash, estimate',
      { unmatchedWords: ['flash,'], valuesSearched: true },
      '"flash," matches no dataset label, theme breadcrumb, code, or dimension value label. Search again without it.',
    ],
    [
      'flash zqxwvplk qjxvbnmw',
      { unmatchedWords: ['zqxwvplk', 'qjxvbnmw'], valuesSearched: true },
      '"zqxwvplk" and "qjxvbnmw" match no dataset label, theme breadcrumb, code, or dimension value label. Search again without them.',
    ],
    [
      'zqxwvplk qjxvbnmw',
      { unmatchedWords: ['zqxwvplk', 'qjxvbnmw'], allWordsUnmatched: true, valuesSearched: true },
      `"zqxwvplk" and "qjxvbnmw" match no dataset label, theme breadcrumb, code, or dimension value label. ${BROADER}`,
    ],
    [
      'DS-056120 flash estimate',
      {
        undisseminatedCodes: ['DS-056120'],
        unmatchedWords: ['DS-056120'],
        valuesSearched: true,
      },
      'Broadening will not find DS-056120: a collection on neither list is not disseminated. Search for its subject instead — "prodcom" or "CN8", for example — to find the DS-* collections Eurostat does disseminate. "DS-056120" matches no dataset label, theme breadcrumb, code, or dimension value label. Search again without it.',
    ],
    [
      'prodcom flash zqxwvplk',
      {
        comextListMissing: true,
        unmatchedWords: ['prodcom', 'zqxwvplk'],
        valuesSearched: true,
      },
      `${COMEXT_UNSEARCHED} ${BROADER}`,
    ],
    [
      'flash zqxwvplk',
      {
        comextListMissing: true,
        unmatchedWords: ['zqxwvplk'],
        wordRemovalCounts: [{ word: 'zqxw', totalMatches: 2 }],
        valuesSearched: true,
      },
      `${COMEXT_UNSEARCHED} Without "zqxw": 2 matches. Search again without one of those words to see its matches.`,
    ],
  ])(
    'includes dimension value label in the dead-word hint for "%s" when valuesSearched is set (#123)',
    async (query, found, expectedHint) => {
      serve({ datasets: [], totalMatches: 0, ...found });
      const result = await run(query);
      expect(errorOf(result).data.recovery.hint).toBe(expectedHint);
      expect(textOf(result)).toContain(`Recovery: ${escapeMarkdownInline(expectedHint)}`);
    },
  );

  it('surfaces value-aware removal counts and dead-word hints through the real service on both surfaces (#123)', async () => {
    const index = await buildDimensionValueIndex(
      oneChunk(
        [
          'hlth_rs_grd2\tmed_spec\tDENT',
          'hlth_rs_prs2\tmed_spec\tPHARM',
          'hlth_rs_prs2\tmed_spec\tPHYSIO',
        ].join('\n'),
      ),
      oneChunk(
        '<?xml version="1.0" encoding="UTF-8"?><m:Structure><m:Structures><s:Codelists><s:Codelist id="MED_SPEC"><s:Code id="DENT"><c:Name xml:lang="en">Dentists</c:Name></s:Code><s:Code id="PHARM"><c:Name xml:lang="en">Pharmacists</c:Name></s:Code><s:Code id="PHYSIO"><c:Name xml:lang="en">Physiotherapists</c:Name></s:Code></s:Codelist></s:Codelists></m:Structures></m:Structure>',
      ),
    );
    await realService({ index });

    const rescued = await run('pharmacists zqxw');
    const rescuedHint =
      'Without "zqxw": 1 match. Search again without one of those words to see its matches.';
    expect(errorOf(rescued).data).toMatchObject({
      reason: 'no_match',
      recovery: { hint: rescuedHint },
    });
    expect(textOf(rescued)).toContain(`Recovery: ${rescuedHint}`);

    const partialDead = await run('pharmacists zqxw qjxv');
    const partialHint =
      '"zqxw" and "qjxv" match no dataset label, theme breadcrumb, code, or dimension value label. Search again without them.';
    expect(errorOf(partialDead).data).toMatchObject({
      reason: 'no_match',
      recovery: { hint: partialHint },
    });
    expect(textOf(partialDead)).toContain(`Recovery: ${partialHint}`);

    const allDead = await run('zqxw qjxv');
    const allDeadHint = `"zqxw" and "qjxv" match no dataset label, theme breadcrumb, code, or dimension value label. ${BROADER}`;
    expect(errorOf(allDead).data).toMatchObject({
      reason: 'no_match',
      recovery: { hint: allDeadHint },
    });
    expect(textOf(allDead)).toContain(`Recovery: ${allDeadHint}`);
  });
});

/** Singular-retry notices, escaping, and real-service wiring on both surfaces (#128). */
describe('eurostatSearchDatasets — singular retry (#128)', () => {
  type Found = Record<string, unknown>;
  type Result = Awaited<ReturnType<typeof runToolContract>>;
  const serve = (found: Found) =>
    vi.mocked(getEurostatCatalogueService).mockReturnValue({
      search: vi.fn().mockResolvedValue(found),
    } as never);
  const run = (query: string, extra: Record<string, unknown> = {}) =>
    runToolContract(eurostatSearchDatasets, { query, ...extra });
  const textOf = (result: Result) =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
  const errorOf = (result: Result) =>
    (
      result.structuredContent as {
        error: { message: string; data: { recovery: { hint: string } } };
      }
    ).error;

  const THROUGH_VALUES =
    'No dataset label, theme breadcrumb, or code holds every word of the query, so these datasets were found by also matching the words they lack at the start of a word in the English labels of their dimension values. Each row\'s matchedValues names those values; a value\'s code filters its dimension in eurostat_query_dataset, as in filters `{"med_spec": ["PHARM"]}`.';
  const COMEXT_UNSEARCHED =
    'The Comext dataflow list could not be loaded, so the DS-* collections (detailed trade and PRODCOM) were not searched; the merge is retried about once a minute. eurostat_get_dataset_info reads a DS-* code directly.';
  const INDEX_UNAVAILABLE =
    'Dimension value labels were not searched because their index has not loaded yet; it loads in the background, so the same search may later find datasets through them.';

  it('emits the singular-retry notice on structuredContent and content[] for single and dual matched forms', async () => {
    serve({
      datasets: mockDatasets,
      totalMatches: 2,
      matchedSingularQueries: ['homicide'],
    });
    const single = await run('homicides');
    const singleNotice = 'No dataset matched "homicides" as typed; these match "homicide".';
    expect((single.structuredContent as Record<string, unknown>).notice).toBe(singleNotice);
    expect(textOf(single)).toContain(`> ${singleNotice}`);

    serve({
      datasets: mockDatasets,
      totalMatches: 2,
      matchedSingularQueries: ['base', 'basis'],
    });
    const dual = await run('bases');
    const dualNotice = 'No dataset matched "bases" as typed; these match "base" or "basis".';
    expect((dual.structuredContent as Record<string, unknown>).notice).toBe(dualNotice);
    expect(textOf(dual)).toContain(`> ${dualNotice}`);
  });

  it('composes limit clamp, singular notice, value-match notice, Comext, and stale disclosures in order', async () => {
    const loadedAt = '2026-10-14T23:35:00.000Z';
    serve({
      datasets: [
        {
          code: 'crim_gen',
          label: 'Crime by offence category',
          type: 'dataset' as const,
          themePath: ['Crime'],
          matchedValues: [{ dimension: 'iccs', code: 'ICCS0501', label: 'Burglary' }],
        },
      ],
      totalMatches: 1,
      matchedThroughValues: true,
      matchedSingularQueries: ['burglary'],
      comextListMissing: true,
      catalogueLoadedAt: loadedAt,
    });
    const result = await run('burglaries', { limit: 1000 });
    const notice = (result.structuredContent as Record<string, unknown>).notice as string;
    expect(notice).toBe(
      `limit requested 1000; applied 100, the supported maximum. No dataset matched "burglaries" as typed; these match "burglary". ${THROUGH_VALUES} ${COMEXT_UNSEARCHED} The catalogue could not be refreshed, so these results come from the copy loaded at ${loadedAt}; datasets Eurostat added or changed since then are not reflected.`,
    );
    expect(textOf(result)).toContain(`> ${notice}`);
  });

  it('keeps structuredContent.notice raw while escaping Markdown-active caller text in content[]', async () => {
    serve({
      datasets: mockDatasets,
      totalMatches: 2,
      matchedThroughValues: true,
      matchedSingularQueries: ['foo *bar* index'],
      comextListMissing: true,
    });
    const result = await run('foo *bar* indexes');
    const rawPrefix =
      'No dataset matched "foo *bar* indexes" as typed; these match "foo *bar* index".';
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.notice).toBe(`${rawPrefix} ${THROUGH_VALUES} ${COMEXT_UNSEARCHED}`);
    const rendered = textOf(result);
    expect(rendered).toContain(escapeMarkdownInline(rawPrefix));
    expect(rendered).not.toContain(rawPrefix);
    // Authored Markdown in the trailing disclosures stays intact.
    expect(rendered).toContain('`{"med_spec": ["PHARM"]}`');
    expect(rendered).toContain(COMEXT_UNSEARCHED);
  });

  it('wires singular catalogue, value-label retry, pagination, and no_match through the real service', async () => {
    const service = new EurostatCatalogueService({} as never, {} as never);
    const internals = service as unknown as {
      buildCache(entries: unknown, flows: unknown[], loadedAt: Date): unknown;
      cache: unknown;
      parseToc(text: string): unknown;
      valueIndex: unknown;
    };
    const row = (title: string, code: string, type: string) =>
      [`"${title}"`, `"${code}"`, `"${type}"`, '""', '""', '""', '""'].join('\t');
    internals.cache = internals.buildCache(
      internals.parseToc(
        [
          '"title"\t"code"\t"type"\t"last update of data"\t"last table structure change"\t"data start"\t"data end"\t"values"',
          row('Database by themes', 'data', 'folder'),
          row('    House price index', 'hpi', 'folder'),
          row('        HICP - household equipment', 'teicp050', 'table'),
          row('        House price index - annual data', 'prc_hpi_a', 'dataset'),
          row('        House price index - quarterly data', 'prc_hpi_q', 'dataset'),
          row('    Crime', 'crim', 'folder'),
          row('        Recorded offences by offence category', 'crim_gen_reg', 'dataset'),
          row('        Health sport participation', 'hlth_sport_cat', 'dataset'),
          row('        Asylum applications', 'migr_asyapp', 'dataset'),
          row('        Death rate by region', 'regional', 'dataset'),
          row('        Causes of death and rates', 'death_all', 'dataset'),
        ].join('\n'),
      ),
      [],
      new Date(),
    );
    async function* oneChunk(text: string): AsyncGenerator<string> {
      yield text;
    }
    const index = await buildDimensionValueIndex(
      oneChunk(
        [
          'crim_gen_reg\ticcs\tICCS0501',
          'crim_gen_reg\tact\tSPORTS',
          'hlth_sport_cat\tact\tSPORTS',
        ].join('\n'),
      ),
      oneChunk(
        '<?xml version="1.0" encoding="UTF-8"?><m:Structure><m:Structures><s:Codelists><s:Codelist id="ICCS"><s:Code id="ICCS0501"><c:Name xml:lang="en">Burglary</c:Name></s:Code></s:Codelist><s:Codelist id="ACT"><s:Code id="SPORTS"><c:Name xml:lang="en">Sports activities</c:Name></s:Code></s:Codelist></s:Codelists></m:Structures></m:Structure>',
      ),
    );
    internals.valueIndex = { failures: 0, retryAt: 0, index };
    vi.mocked(getEurostatCatalogueService).mockReturnValue(service);

    // Catalogue singular retry + Tier 0 ordering + page 2 preserves notice.
    for (const query of ['death rates', '“Death rates”', 'death / rates?']) {
      const first = await run(query, { limit: 1 });
      const notice = '1 additional dataset matched the whole-word singular "rate".';
      expect(first.structuredContent).toMatchObject({
        query,
        totalMatches: 2,
        notice,
        datasets: [{ code: 'death_all' }],
      });
      expect(textOf(first)).toContain(notice);
      const cursor = (first.structuredContent as { nextCursor: string }).nextCursor;
      const last = await run(query, { cursor });
      expect(last.structuredContent).toMatchObject({ datasets: [{ code: 'regional' }], notice });
      expect(textOf(last)).toContain('Death rate by region');
      expect(textOf(last)).toContain(notice);
      const miss = await run(`${query} zzqxx`);
      expect(errorOf(miss).data.recovery.hint).toContain('Without "zzqxx": 2 matches.');
      expect(textOf(miss)).toContain('Without "zzqxx": 2 matches.');
    }
    const quotedHpi = await run('house price indexes,');
    expect(quotedHpi.structuredContent).toMatchObject({ totalMatches: 3 });
    expect(textOf(quotedHpi)).toContain('house price index');
    for (const query of [
      'house price indexes,',
      '“house price indexes”',
      'house price indexes',
      'house price indexes, indexes,',
    ]) {
      const miss = await run(`${query} zzqxx`);
      expect(errorOf(miss).data.recovery.hint, query).toContain('Without "zzqxx": 3 matches.');
      expect(textOf(miss)).toContain('Without "zzqxx": 3 matches.');
    }
    const quotedSports = await run('“sports”');
    expect(quotedSports.structuredContent).toMatchObject({ totalMatches: 2 });
    expect(textOf(quotedSports)).toContain('Sports activities');
    const hpiP1 = await run('house price indexes', { limit: 2 });
    expect(hpiP1.isError).toBeFalsy();
    const hpiNotice =
      'No dataset matched "house price indexes" as typed; these match "house price index".';
    const hpiS1 = hpiP1.structuredContent as {
      datasets: Array<{ code: string }>;
      nextCursor: string;
      notice: string;
      totalMatches: number;
    };
    expect(hpiS1.datasets.map((d) => d.code)).toEqual(['prc_hpi_a', 'prc_hpi_q']);
    expect(hpiS1.totalMatches).toBe(3);
    expect(hpiS1.notice).toBe(hpiNotice);
    expect(textOf(hpiP1)).toContain(hpiNotice);
    expect(textOf(hpiP1)).not.toMatch(/\bindexe\b/);

    const hpiP2 = await run('house price indexes', { cursor: hpiS1.nextCursor });
    expect(
      hpiP2.structuredContent as { datasets: Array<{ code: string }>; notice: string },
    ).toMatchObject({
      datasets: [{ code: 'teicp050' }],
      notice: hpiNotice,
    });
    expect(textOf(hpiP2)).toContain(hpiNotice);

    // Multi-line query with heading syntax stays raw in structuredContent and safely escaped in content[].
    serve({
      datasets: mockDatasets,
      totalMatches: 1,
      matchedSingularQueries: ['homicide heading'],
    });
    const multiline = await run('homicides\n# heading');
    const rawMulti =
      'No dataset matched "homicides\n# heading" as typed; these match "homicide heading".';
    expect((multiline.structuredContent as Record<string, unknown>).notice).toBe(rawMulti);
    expect(textOf(multiline)).toContain(
      '> No dataset matched "homicides\\\n> \\# heading" as typed; these match "homicide heading".',
    );
    vi.mocked(getEurostatCatalogueService).mockReturnValue(service);

    // Value-label singular retry.
    const burg = await run('burglaries');
    expect(burg.structuredContent).toMatchObject({
      totalMatches: 1,
      notice: `No dataset matched "burglaries" as typed; these match "burglary". ${THROUGH_VALUES}`,
      datasets: [
        {
          code: 'crim_gen_reg',
          matchedValues: [{ dimension: 'iccs', code: 'ICCS0501', label: 'Burglary' }],
        },
      ],
    });
    expect(textOf(burg)).toContain('**Matched values:** `iccs=ICCS0501` Burglary');

    // Baseline typed value match keeps typed rows and emits no singular notice.
    const sports = await run('sports');
    expect(sports.structuredContent).toMatchObject({
      totalMatches: 2,
      notice: THROUGH_VALUES,
    });
    expect((sports.structuredContent as { notice: string }).notice).not.toContain('as typed');

    // Failed singular retry preserves typed no_match hint.
    const asylum = await run('asylum seekers');
    expect(errorOf(asylum).data.recovery.hint).toBe(
      'Without "seekers": 1 match. Search again without one of those words to see its matches.',
    );

    // While value index is loading, value-only plural keeps INDEX_UNAVAILABLE sentence.
    internals.valueIndex = { failures: 0, retryAt: 0, loading: new Promise(() => {}) };
    const burgLoading = await run('burglaries');
    expect(errorOf(burgLoading).data.recovery.hint).toContain(INDEX_UNAVAILABLE);
    expect(textOf(burgLoading)).toContain(INDEX_UNAVAILABLE);
  });

  it('passes MCP definition linter with zero errors and zero warnings', () => {
    const report = validateDefinitions({ tools: [eurostatSearchDatasets] });
    expect(report.passed).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('renders matchedValueCount and cut-row notice on both surfaces while keeping authored backticks unescaped (#136)', async () => {
    const CAPPED_NOTICE =
      'Each row lists at most 10 matchedValues (matchedValueCount gives the total); call eurostat_get_dimension_values with dimension and filter to inspect every matching code.';
    const tenValues = Array.from({ length: 10 }, (_, idx) => ({
      dimension: idx === 0 ? 'geo' : 'nace_r2',
      code: idx === 0 ? 'DE' : `C${String(idx).padStart(2, '0')}`,
      label: idx === 0 ? 'Germany' : `Manufacture of item ${idx}`,
    }));
    const uncutRow = {
      code: 'migr_asyunaa',
      label: 'Asylum applicants',
      type: 'dataset' as const,
      themePath: ['Population'],
      matchedValues: [{ dimension: 'geo', code: 'DE', label: 'Germany' }],
      matchedValueCount: 1,
    };
    const cutRow = {
      code: 'sbs_sc_ind_r2',
      label: 'Annual enterprise statistics',
      type: 'dataset' as const,
      themePath: ['Business'],
      matchedValues: tenValues,
      matchedValueCount: 105,
    };

    // Uncut page: no cut-row notice, heading stays "**Matched values:**"
    serve({
      datasets: [uncutRow],
      totalMatches: 1,
      matchedThroughValues: true,
    });
    const uncut = await run('asylum germany');
    expect((uncut.structuredContent as { notice: string }).notice).toBe(THROUGH_VALUES);
    expect(textOf(uncut)).toContain('**Matched values:** `geo=DE` Germany');
    expect(textOf(uncut)).not.toContain('Matched values (');

    // Mixed page (one cut row + one uncut row): renders "(10 of 105)" on cut row, plain heading on uncut row, one cut-row notice.
    serve({
      datasets: [cutRow, uncutRow],
      totalMatches: 2,
      matchedThroughValues: true,
    });
    const mixed = await run('manufacture germany');
    expect(mixed.structuredContent).toMatchObject({
      datasets: [
        { code: 'sbs_sc_ind_r2', matchedValueCount: 105 },
        { code: 'migr_asyunaa', matchedValueCount: 1 },
      ],
      notice: `${THROUGH_VALUES} ${CAPPED_NOTICE}`,
    });
    const mixedText = textOf(mixed);
    expect(mixedText).toContain('**Matched values (10 of 105):** `geo=DE` Germany;');
    expect(mixedText).toContain('**Matched values:** `geo=DE` Germany');
    // Authored backticks in MATCHED_THROUGH_VALUES stay unescaped when followed by CAPPED_NOTICE.
    expect(mixedText).toContain('`{"med_spec": ["PHARM"]}`');
    expect(mixedText).toContain(CAPPED_NOTICE);

    // Full composed notice stack: limit clamp + singular with Markdown + THROUGH_VALUES + CAPPED_NOTICE + COMEXT + STALE.
    const loadedAt = '2026-10-14T23:35:00.000Z';
    serve({
      datasets: [cutRow],
      totalMatches: 1,
      matchedThroughValues: true,
      matchedSingularQueries: ['foo *bar* widget'],
      comextListMissing: true,
      catalogueLoadedAt: loadedAt,
    });
    const composed = await run('foo *bar* widgets', { limit: 500 });
    const rawPrefix =
      'limit requested 500; applied 100, the supported maximum. No dataset matched "foo *bar* widgets" as typed; these match "foo *bar* widget".';
    const staleSentence = `The catalogue could not be refreshed, so these results come from the copy loaded at ${loadedAt}; datasets Eurostat added or changed since then are not reflected.`;
    const expectedNotice = `${rawPrefix} ${THROUGH_VALUES} ${CAPPED_NOTICE} ${COMEXT_UNSEARCHED} ${staleSentence}`;
    expect((composed.structuredContent as { notice: string }).notice).toBe(expectedNotice);
    const composedText = textOf(composed);
    expect(composedText).toContain(escapeMarkdownInline(rawPrefix));
    expect(composedText).not.toContain(rawPrefix);
    expect(composedText).toContain('`{"med_spec": ["PHARM"]}`');
    expect(composedText).toContain(CAPPED_NOTICE);
    expect(composedText).toContain(COMEXT_UNSEARCHED);
    expect(composedText).toContain(staleSentence);
  });

  it('wires matchedValues capping and per-page cut-row notices through the real service (#136)', async () => {
    const CAPPED_NOTICE =
      'Each row lists at most 10 matchedValues (matchedValueCount gives the total); call eurostat_get_dimension_values with dimension and filter to inspect every matching code.';
    const service = new EurostatCatalogueService({} as never, {} as never);
    const internals = service as unknown as {
      buildCache(entries: unknown, flows: unknown[], loadedAt: Date): unknown;
      cache: unknown;
      parseToc(text: string): unknown;
      valueIndex: unknown;
    };
    const row = (title: string, code: string, type: string) =>
      [`"${title}"`, `"${code}"`, `"${type}"`, '""', '""', '""', '""'].join('\t');
    internals.cache = internals.buildCache(
      internals.parseToc(
        [
          '"title"\t"code"\t"type"\t"last update of data"\t"last table structure change"\t"data start"\t"data end"\t"values"',
          row('Database by themes', 'data', 'folder'),
          row('    Business', 'bus', 'folder'),
          row('        Enterprise statistics cut', 'ds_cut', 'dataset'),
          row('        Enterprise statistics uncut', 'ds_uncut', 'dataset'),
        ].join('\n'),
      ),
      [],
      new Date(),
    );
    const metabaseLines = ['ds_cut\tgeo\tDE', 'ds_uncut\tgeo\tDE'];
    const naceXml: string[] = [];
    for (let i = 1; i <= 12; i++) {
      const code = `M${String(i).padStart(2, '0')}`;
      metabaseLines.push(`ds_cut\tnace_r2\t${code}`);
      naceXml.push(
        `<s:Code id="${code}"><c:Name xml:lang="en">Manufacture item ${i}</c:Name></s:Code>`,
      );
    }
    metabaseLines.push('ds_cut\tnace_r2\tN78', 'ds_uncut\tnace_r2\tM01', 'ds_uncut\tnace_r2\tN78');
    naceXml.push('<s:Code id="N78"><c:Name xml:lang="en">Employment activities</c:Name></s:Code>');
    async function* oneChunk(text: string): AsyncGenerator<string> {
      yield text;
    }
    const index = await buildDimensionValueIndex(
      oneChunk(metabaseLines.join('\n')),
      oneChunk(
        `<m:Structure><s:Codelists><s:Codelist id="GEO"><s:Code id="DE"><c:Name xml:lang="en">Germany</c:Name></s:Code></s:Codelist><s:Codelist id="NACE_R2">${naceXml.join('')}</s:Codelist></s:Codelists></m:Structure>`,
      ),
    );
    internals.valueIndex = { failures: 0, retryAt: 0, index };
    vi.mocked(getEurostatCatalogueService).mockReturnValue(service);

    // Page 1 has ds_cut (14 matching values -> capped at 10) => cut-row notice present
    const p1 = await run('manufacture employment germany', { limit: 1 });
    expect(p1.isError).toBeFalsy();
    const s1 = p1.structuredContent as {
      datasets: Array<{ code: string; matchedValueCount?: number; matchedValues?: unknown[] }>;
      nextCursor: string;
      notice: string;
    };
    expect(s1.datasets[0]?.code).toBe('ds_cut');
    expect(s1.datasets[0]?.matchedValues).toHaveLength(10);
    expect(s1.datasets[0]?.matchedValueCount).toBe(14);
    expect(s1.notice).toBe(`${THROUGH_VALUES} ${CAPPED_NOTICE}`);
    expect(textOf(p1)).toContain('**Matched values (10 of 14):**');
    expect(textOf(p1)).toContain('`nace_r2=N78`');

    // Page 2 has ds_uncut (3 matching values -> uncut) => NO cut-row notice
    const p2 = await run('manufacture employment germany', { cursor: s1.nextCursor });
    expect(p2.isError).toBeFalsy();
    const s2 = p2.structuredContent as {
      datasets: Array<{ code: string; matchedValueCount?: number; matchedValues?: unknown[] }>;
      notice: string;
    };
    expect(s2.datasets[0]?.code).toBe('ds_uncut');
    expect(s2.datasets[0]?.matchedValues).toHaveLength(3);
    expect(s2.datasets[0]?.matchedValueCount).toBe(3);
    expect(s2.notice).toBe(THROUGH_VALUES);
    expect(textOf(p2)).toContain('**Matched values:**');
    expect(textOf(p2)).not.toContain('Matched values (');
  });
});
