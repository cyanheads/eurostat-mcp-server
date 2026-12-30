/**
 * @fileoverview Unit and integration tests for EurostatMethodologyService.
 * @module tests/services/eurostat-methodology/eurostat-methodology-service.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as serverConfig from '@/config/server-config.js';
import { initEurostatDataService } from '@/services/eurostat-data/eurostat-data-service.js';
import {
  EurostatMethodologyService,
  parseDocumentIdentifier,
} from '@/services/eurostat-methodology/eurostat-methodology-service.js';

const readFixture = (name: string): string =>
  readFileSync(new URL(`../../fixtures/methodology/${name}`, import.meta.url), 'utf8');

const readRootFixture = (name: string): string =>
  readFileSync(new URL(`../../fixtures/${name}`, import.meta.url), 'utf8');

const DEFAULT_BASE = 'https://ec.europa.eu/eurostat/api/dissemination';

describe('parseDocumentIdentifier', () => {
  it.each([
    ['employ_esms', 'employ_esms'],
    ['EMPLOY_ESMS', 'employ_esms'],
    ['  employ_esms.htm  ', 'employ_esms'],
    ['EF_SIMS.HTM', 'ef_sims'],
    ['sdg_01_41_esmsip2', 'sdg_01_41_esmsip2'],
    ['https://ec.europa.eu/eurostat/cache/metadata/en/reg_lmk_esms.htm', 'reg_lmk_esms'],
    [
      'https://ec.europa.eu/eurostat/cache/metadata/EN/employ_simslfs2_es.htm',
      'employ_simslfs2_es',
    ],
    ['http://ec.europa.eu/eurostat/cache/metadata/en/employ_esms.htm#compar_geo', 'employ_esms'],
  ])('normalizes valid document input %s → %s', (input, expected) => {
    expect(parseDocumentIdentifier(input, DEFAULT_BASE)).toBe(expected);
  });

  it('also accepts the configured baseUrl host', () => {
    expect(
      parseDocumentIdentifier(
        'http://127.0.0.1:4123/eurostat/cache/metadata/en/employ_esms.htm',
        'http://127.0.0.1:4123/eurostat/api/dissemination',
      ),
    ).toBe('employ_esms');
  });

  it.each([
    '',
    '   ',
    '../employ_esms',
    'en/employ_esms',
    'employ_esms.html',
    'employ_esms?x=1',
    'employ_esms#frag',
    'employ esms',
    'https://evil.example/eurostat/cache/metadata/en/employ_esms.htm',
    'https://ec.europa.eu.evil.example/eurostat/cache/metadata/en/employ_esms.htm',
    'https://ec.europa.eu/eurostat/cache/metadata/en/employ_esms.htm?foo=bar',
    'https://ec.europa.eu/eurostat/cache/metadata/en/../en/employ_esms.htm',
    'https://ec.europa.eu/eurostat/cache/metadata/en/%2e%2e/employ_esms.htm',
    'https://ec.europa.eu/eurostat/cache/metadata/en/a\\b.htm',
    'https://ec.europa.eu/other/path/employ_esms.htm',
    'ftp://ec.europa.eu/eurostat/cache/metadata/en/employ_esms.htm',
  ])('rejects invalid document input %s as invalid_document', (bad) => {
    expect(() => parseDocumentIdentifier(bad, DEFAULT_BASE)).toThrowError(
      expect.objectContaining({
        code: JsonRpcErrorCode.ValidationError,
        data: expect.objectContaining({ reason: 'invalid_document' }),
      }),
    );
  });
});

describe('EurostatMethodologyService', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let service: EurostatMethodologyService;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    initEurostatDataService({} as never, {} as never);
    service = new EurostatMethodologyService({} as never, {} as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('rejects neither/both datasetCode and document and invalid document with zero fetches', async () => {
    const ctx = createMockContext();
    await expect(service.getMethodology({}, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'conflicting_params' },
    });
    await expect(
      service.getMethodology({ datasetCode: 'lfst_r_lfu3rt', document: 'employ_esms' }, ctx),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'conflicting_params' },
    });
    await expect(
      service.getMethodology(
        { document: 'https://evil.example/eurostat/cache/metadata/en/employ_esms.htm' },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_document' },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('expands legacy concepts once across cached URL and slug reads', async () => {
    fetchMock.mockResolvedValueOnce(new Response(readFixture('tour_occ_esmssp_be.htm.txt')));
    const ctx = createMockContext();
    const document = 'tour_occ_esmssp_be';
    const outline = await service.getMethodology({ document }, ctx);
    const result = await service.getMethodology(
      {
        document: 'https://ec.europa.eu/eurostat/cache/metadata/EN/tour_occ_esmssp_be.htm',
        sections: ['#STAT_PRES', 'stat_conc_def', 'missing'],
      },
      ctx,
    );
    expect(result.unknownSections).toEqual(['missing']);
    expect(result.sections?.map((s) => s.id)).toEqual(['stat_conc_def']);
    expect(outline.outline?.find((s) => s.id === 'stat_pres')?.length).toBe(
      result.sections?.[0]?.content.length,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('resolves dataset_code via ?references=none, caches both status and document, and reuses warm cache with 0 extra fetches', async () => {
    const ctx = createMockContext();
    const dfXml = readFixture('df-lfst-r-lfu3rt-none.xml');
    const regHtml = readFixture('reg_lmk_esms.htm.txt');
    const dataflowUrls: URL[] = [];
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/sdmx/2.1/dataflow/ESTAT/lfst_r_lfu3rt')) {
        dataflowUrls.push(url);
        return new Response(dfXml, { status: 200 });
      }
      if (url.pathname === '/eurostat/cache/metadata/en/reg_lmk_esms.htm') {
        return new Response(regHtml, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const outline = await service.getMethodology({ datasetCode: 'lfst_r_lfu3rt' }, ctx);
    expect(dataflowUrls).toHaveLength(1);
    expect(dataflowUrls[0]?.searchParams.get('references')).toBe('none');
    expect(outline.document).toBe('reg_lmk_esms');
    expect(outline.datasetCode).toBe('lfst_r_lfu3rt');
    expect(outline.outline?.length).toBeGreaterThan(50);
    expect(outline.relatedDocuments).toEqual([
      expect.objectContaining({ document: 'employ_esms' }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Second call with sections hits both StatusPart cache and BoundedCache: 0 extra fetches!
    const sec = await service.getMethodology(
      { datasetCode: 'LFST_R_LFU3RT', sections: ['#COMPAR_GEO', 'compar_geo'] },
      ctx,
    );
    expect(sec.document).toBe('reg_lmk_esms');
    expect(sec.sections).toHaveLength(1);
    expect(sec.sections?.[0]?.id).toBe('compar_geo');
    expect(sec.outline).toBeUndefined();
    expect(sec.relatedDocuments).toBeUndefined();
    expect(sec.annexes).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('routes Comext DS-* dataset_code to the Comext host and fetches ESMS from baseUrl origin', async () => {
    const ctx = createMockContext();
    const comextStatus = readRootFixture('status-ds-045409.xml');
    const regHtml = readFixture('reg_lmk_esms.htm.txt');
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/comext/dissemination/sdmx/2.1/dataflow/ESTAT/DS-045409')) {
        return new Response(comextStatus, { status: 200 });
      }
      if (url.pathname === '/eurostat/cache/metadata/en/ext_go_detail_sims.htm') {
        return new Response(regHtml, { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const result = await service.getMethodology({ datasetCode: 'DS-045409' }, ctx);
    expect(result.document).toBe('ext_go_detail_sims');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fails no_metadata on datasets without ESMS_HTML and caches the status so repeats send 0 fetches', async () => {
    const ctx = createMockContext();
    const nrgXml = readFixture('df-nrg-d-cv-none.xml');
    fetchMock.mockResolvedValue(new Response(nrgXml, { status: 200 }));

    await expect(service.getMethodology({ datasetCode: 'nrg_d_cv' }, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_metadata', datasetCode: 'nrg_d_cv' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Repeat uses cached StatusPart (metadataUrl undefined) — 0 extra fetches
    await expect(service.getMethodology({ datasetCode: 'NRG_D_CV' }, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_metadata' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('handles partial unknown sections with unknownSections + validSections and fails all-unknown as section_not_found', async () => {
    const ctx = createMockContext();
    fetchMock.mockResolvedValueOnce(
      new Response(readFixture('employ_esms.htm.txt'), { status: 200 }),
    );

    // Partial match: deduplicates parent + child in document order and reports unknown ID
    const partial = await service.getMethodology(
      { document: 'employ_esms', sections: ['coher_compar', 'compar_geo', 'bogus_sec'] },
      ctx,
    );
    expect(partial.sections?.map((s) => s.id)).toContain('compar_geo');
    // compar_geo appears only once despite both parent and child requested
    expect(partial.sections?.filter((s) => s.id === 'compar_geo')).toHaveLength(1);
    expect(partial.unknownSections).toEqual(['bogus_sec']);
    expect(partial.validSections).toContain('compar_geo');

    // Total miss fails section_not_found with unknownSections + validSections (0 extra fetches — cached!)
    await expect(
      service.getMethodology(
        { document: 'employ_esms', sections: ['no_such_1', '#no_such_2'] },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'section_not_found',
        document: 'employ_esms',
        unknownSections: ['no_such_1', 'no_such_2'],
        validSections: expect.arrayContaining(['compar_geo']),
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('maps 404 to not_found, 200 non-ESMS HTML to non-retryable upstream_fault, and never caches failures', async () => {
    const ctx = createMockContext();
    fetchMock.mockResolvedValueOnce(new Response('Not Found', { status: 404 }));
    await expect(service.getMethodology({ document: 'missing_esms' }, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'not_found', document: 'missing_esms' },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 200 non-ESMS HTML fails immediately (no retry!) and is not cached
    fetchMock.mockResolvedValueOnce(
      new Response('<html><body>Maintenance</body></html>', { status: 200 }),
    );
    await expect(service.getMethodology({ document: 'missing_esms' }, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'upstream_fault', document: 'missing_esms', retryable: false },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Subsequent call succeeds because neither failure was cached
    fetchMock.mockResolvedValueOnce(
      new Response(readFixture('reg_lmk_esms.htm.txt'), { status: 200 }),
    );
    const ok = await service.getMethodology({ document: 'missing_esms' }, ctx);
    expect(ok.outline?.length).toBeGreaterThan(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('deduplicates concurrent in-flight loads and isolates per-caller aborts', async () => {
    let resolveFetch!: (res: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const abort1 = new AbortController();
    const abort2 = new AbortController();
    const p1 = service.getMethodology(
      { document: 'reg_lmk_esms' },
      createMockContext({ signal: abort1.signal }),
    );
    const p2 = service.getMethodology(
      { document: 'reg_lmk_esms' },
      createMockContext({ signal: abort2.signal }),
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    abort1.abort();
    await expect(p1).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });

    // Caller 2 still resolves from the shared in-flight request!
    resolveFetch(new Response(readFixture('reg_lmk_esms.htm.txt'), { status: 200 }));
    const res2 = await p2;
    expect(res2.document).toBe('reg_lmk_esms');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries transient HTTP 503 / 429 and maps deadline exhaustion to retry_deadline_exceeded', async () => {
    vi.useFakeTimers();
    const baseCfg = serverConfig.getServerConfig();
    vi.spyOn(serverConfig, 'getServerConfig').mockReturnValue({
      ...baseCfg,
      requestTimeoutMs: 4_000,
    });

    // Transient 503 then recovery on attempt 2
    fetchMock
      .mockResolvedValueOnce(new Response('Busy', { status: 503 }))
      .mockResolvedValueOnce(new Response(readFixture('reg_lmk_esms.htm.txt'), { status: 200 }));
    const ctx = createMockContext();
    const recoveredPromise = service.getMethodology({ document: 'reg_lmk_esms' }, ctx);
    await vi.advanceTimersByTimeAsync(5_000);
    const recovered = await recoveredPromise;
    expect(recovered.document).toBe('reg_lmk_esms');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Persistent hung fetch exceeds deadline → retry_deadline_exceeded
    fetchMock.mockImplementation(
      (_input: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );
    const hung = service.getMethodology({ document: 'slow_esms' }, ctx);
    const expectation = expect(hung).rejects.toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', document: 'slow_esms', retryable: true },
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await expectation;
  });
});
