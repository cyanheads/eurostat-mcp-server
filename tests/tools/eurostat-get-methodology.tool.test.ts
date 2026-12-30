/**
 * @fileoverview Contract, linter, and dual-surface tests for eurostat_get_methodology.
 * @module tests/tools/eurostat-get-methodology.tool.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { validateDefinitions } from '@cyanheads/mcp-ts-core/linter';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurostatGetMethodology } from '@/mcp-server/tools/definitions/eurostat-get-methodology.tool.js';
import { initEurostatDataService } from '@/services/eurostat-data/eurostat-data-service.js';
import { initEurostatMethodologyService } from '@/services/eurostat-methodology/eurostat-methodology-service.js';

const readFixture = (name: string): string =>
  readFileSync(new URL(`../fixtures/methodology/${name}`, import.meta.url), 'utf8');

const textOf = (content: ReadonlyArray<{ text?: string; type: string }>): string =>
  content.map((block) => ('text' in block && block.text ? block.text : '')).join('\n');

describe('eurostat_get_methodology', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    initEurostatDataService({} as never, {} as never);
    initEurostatMethodologyService({} as never, {} as never);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('passes MCP definition linter with zero errors and zero warnings', () => {
    const report = validateDefinitions({ tools: [eurostatGetMethodology] });
    expect(report.passed).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('reads legacy outlines, inline annexes and nested data tables on both surfaces', async () => {
    fetchMock.mockResolvedValueOnce(new Response(readFixture('tour_occ_esmssp_be.htm.txt')));
    const document = 'tour_occ_esmssp_be';
    const outline = await runToolContract(eurostatGetMethodology, { document });
    const sc = eurostatGetMethodology.output.parse(outline.structuredContent);
    const pdf = 'https://ec.europa.eu/eurostat/cache/metadata/Annexes/tour_occ_esmssp_be_an_1.pdf';
    expect(sc.annexes).toEqual([{ title: 'formI02B01NO', url: pdf }]);
    expect(sc.title).toBe('Occupancy of tourist accommodation establishments (tour_occ)');
    expect(sc.compilingAgency).toContain('SPF Economie');
    expect(sc.lastUpdated).toBe('23 September 2024');
    expect(sc.outline?.map((entry) => entry.id)).toEqual([
      'meta_last_update',
      'stat_pres',
      'stat_conc_def',
      'coll_method',
    ]);
    expect(sc.outline?.[1]?.title).toBe('Statistical presentation');
    const md = textOf(outline.content);
    expect(md).toContain(pdf);
    expect(md).toContain('SPF Economie');
    expect(md).not.toContain('Top');
    const read = await runToolContract(eurostatGetMethodology, {
      document,
      sections: ['stat_pres'],
    });
    const section = eurostatGetMethodology.output.parse(read.structuredContent).sections?.[0];
    expect(section?.number).toBe('3.4');
    for (const text of [section?.content, textOf(read.content)]) {
      expect(text).toContain('| 3.4.1 Statistical concepts and definitions |');
      expect(text).toContain('3.4.2 Additional comments');
      expect(text).not.toContain('formI02B01NO');
    }
  });

  it('preserves numeric superscripts across body contexts on both surfaces', async () => {
    const document = 'numeric';
    fetchMock.mockResolvedValueOnce(
      new Response(`<div id="detailContentDisseminated">
      <button><a class="bookm-concept" name="units"></a><h2>1. Units</h2></button>
      <ul><li>Exabytes (10<sup>9</sup>&nbsp;Gb)</li></ul>
      <p>Law on Pollution section 32<sup>7</sup></p>
      <table><tr><td>1</td><td><sup>2</sup></td></tr>
      <tr><td><a href="https://example.org/10">10<sup>−3</sup></a></td><td>3<sup>+12</sup></td></tr></table>
      </div>`),
    );
    const read = await runToolContract(eurostatGetMethodology, { document, sections: ['units'] });
    const body = eurostatGetMethodology.output.parse(read.structuredContent).sections?.[0]?.content;
    for (const text of [body, textOf(read.content)]) {
      expect(text).toContain('Exabytes (10^9 Gb)');
      expect(text).toContain('Law on Pollution section 32^7');
      expect(text).toContain('| 1 | 2 |');
      expect(text).toContain('[10^−3](https://example.org/10)');
      expect(text).toContain('3^+12');
    }
    const result = await runToolContract(eurostatGetMethodology, { document });
    expect(result.structuredContent).toMatchObject({ outline: [{ length: body?.length }] });
  });

  it('keeps tool descriptions and error contract free of env vars, HTTP status codes, and internal params', () => {
    const serialized = JSON.stringify({
      description: eurostatGetMethodology.description,
      errors: eurostatGetMethodology.errors,
    });
    expect(serialized).not.toMatch(
      /EUROSTAT_|references=none|ESMS_HTML|\b(?:200|404|429|500|503)\b/,
    );
  });

  it('returns outline, relatedDocuments, and annexes on both surfaces for dataset_code and supports code alias', async () => {
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/sdmx/2.1/dataflow/ESTAT/lfst_r_lfu3rt')) {
        return new Response(readFixture('df-lfst-r-lfu3rt-none.xml'), { status: 200 });
      }
      if (url.pathname === '/eurostat/cache/metadata/en/reg_lmk_esms.htm') {
        return new Response(readFixture('reg_lmk_esms.htm.txt'), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const result = await runToolContract(eurostatGetMethodology, {
      dataset_code: 'lfst_r_lfu3rt',
    });
    expect(result.isError).not.toBe(true);
    const sc = eurostatGetMethodology.output.parse(result.structuredContent);
    expect(sc.document).toBe('reg_lmk_esms');
    expect(sc.datasetCode).toBe('lfst_r_lfu3rt');
    expect(sc.title).toContain('Regional labour market statistics');
    expect(sc.lastUpdated).toBe('1 March 2024');
    expect(sc.outline?.length).toBeGreaterThan(50);
    expect(sc.relatedDocuments).toEqual([expect.objectContaining({ document: 'employ_esms' })]);
    expect(sc.sections).toBeUndefined();

    const md = textOf(result.content);
    expect(md).toContain('reg_lmk_esms');
    expect(md).toContain('lfst_r_lfu3rt');
    expect(md).toContain('1 March 2024');
    expect(md).toContain('## Outline');
    expect(md).toContain('## Related Documents');
    expect(md).toContain('employ_esms');

    // `code` alias resolves identically (and hits warm caches — 0 extra fetches)
    const aliased = await runToolContract(eurostatGetMethodology, {
      code: 'lfst_r_lfu3rt',
    } as never);
    expect(aliased.isError).not.toBe(true);
    expect(aliased.structuredContent).toEqual(result.structuredContent);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Document with annexes renders annexes on both structuredContent and content[]
    fetchMock.mockResolvedValueOnce(
      new Response(readFixture('une_rt_m_esms.htm.txt'), { status: 200 }),
    );
    const withAnnexes = await runToolContract(eurostatGetMethodology, {
      document: 'une_rt_m_esms',
    });
    expect(withAnnexes.isError).not.toBe(true);
    const annexSc = eurostatGetMethodology.output.parse(withAnnexes.structuredContent);
    expect(annexSc.annexes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: 'https://ec.europa.eu/eurostat/cache/metadata/Annexes/une_rt_m_esms_an_1.pdf',
        }),
        expect.objectContaining({
          url: 'https://ec.europa.eu/eurostat/cache/metadata/Annexes/une_rt_m_esms_an_footnote.xlsx',
        }),
      ]),
    );
    const annexMd = textOf(withAnnexes.content);
    expect(annexMd).toContain(`## Annexes (${annexSc.annexes?.length})`);
    expect(annexMd).toContain(
      'https://ec.europa.eu/eurostat/cache/metadata/Annexes/une_rt_m_esms_an_1.pdf',
    );
    expect(annexMd).toContain(
      'https://ec.europa.eu/eurostat/cache/metadata/Annexes/une_rt_m_esms_an_footnote.xlsx',
    );
  });

  it('fetches sections on both surfaces, expands parent IDs, and surfaces partial-unknown notice', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(readFixture('sdg_01_41_esmsip2.htm.txt'), { status: 200 }),
    );

    const result = await runToolContract(eurostatGetMethodology, {
      document: 'https://ec.europa.eu/eurostat/cache/metadata/EN/sdg_01_41_esmsip2.htm',
      sections: ['compar_geo', 'not*a_section'],
    });
    expect(result.isError).not.toBe(true);
    const sc = result.structuredContent as {
      document: string;
      notice?: string;
      sections?: Array<{ content: string; id: string; number: string; title: string }>;
    };
    expect(sc.document).toBe('sdg_01_41_esmsip2');
    expect(sc.sections?.map((s) => s.id)).toEqual(['compar_geo_grade', 'compar_geo_comment']);
    // structuredContent carries raw unescaped notice text; content[] escapes Markdown inline
    expect(sc.notice).toContain('not*a_section');
    expect(sc.notice).not.toContain('not\\*a_section');
    expect(sc.notice).toContain('compar_geo');

    const md = textOf(result.content);
    expect(md).toContain('All EU MS');
    expect(md).toContain('Data are comparable between all EU Member States');
    expect(md).toContain('not\\*a_section');
  });

  it('handles blank optional inputs via framework blank-as-unset on readOnlyHint: true', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(readFixture('employ_esqrs_uk.htm.txt'), { status: 200 }),
    );

    // Blank dataset_code beside valid document succeeds
    const ok = await runToolContract(eurostatGetMethodology, {
      dataset_code: '',
      document: 'employ_esqrs_uk',
    } as never);
    expect(ok.isError).not.toBe(true);
    const sc = eurostatGetMethodology.output.parse(ok.structuredContent);
    expect(sc.document).toBe('employ_esqrs_uk');
    expect(sc.compilingAgency).toBe('Office for National Statistics');
    expect(sc.lastUpdated).toBeUndefined();
    expect(textOf(ok.content)).toContain('Office for National Statistics');

    // Both blank → conflicting_params
    const bothBlank = await runToolContract(eurostatGetMethodology, {
      dataset_code: '',
      document: '',
    } as never);
    expect(bothBlank.isError).toBe(true);
    expect(bothBlank.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'conflicting_params' },
      },
    });
  });

  it('surfaces all declared error reasons with recovery hints on both surfaces', async () => {
    // 1. conflicting_params (neither / both)
    for (const args of [{}, { dataset_code: 'lfst_r_lfu3rt', document: 'employ_esms' }]) {
      const res = await runToolContract(eurostatGetMethodology, args);
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'conflicting_params', recovery: { hint: expect.any(String) } },
        },
      });
      expect(textOf(res.content)).toContain('reason conflicting_params');
    }

    // 2. invalid_document (0 fetches)
    const invalid = await runToolContract(eurostatGetMethodology, {
      document: 'https://evil.example/eurostat/cache/metadata/en/employ_esms.htm',
    });
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_document', recovery: { hint: expect.any(String) } },
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // 3. no_metadata
    fetchMock.mockResolvedValueOnce(
      new Response(readFixture('df-nrg-d-cv-none.xml'), { status: 200 }),
    );
    const noMeta = await runToolContract(eurostatGetMethodology, { dataset_code: 'nrg_d_cv' });
    expect(noMeta.isError).toBe(true);
    expect(noMeta.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'no_metadata', recovery: { hint: expect.any(String) } },
      },
    });
    expect(textOf(noMeta.content)).toContain('reason no_metadata');

    // 4. not_found (document 404)
    fetchMock.mockResolvedValueOnce(new Response('Not found', { status: 404 }));
    const missing = await runToolContract(eurostatGetMethodology, { document: 'unknown_doc' });
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'not_found', recovery: { hint: expect.any(String) } },
      },
    });
    expect(textOf(missing.content)).toContain('reason not_found');

    // 5. section_not_found
    fetchMock.mockResolvedValueOnce(
      new Response(readFixture('une_rt_m_esms.htm.txt'), { status: 200 }),
    );
    const badSec = await runToolContract(eurostatGetMethodology, {
      document: 'une_rt_m_esms',
      sections: ['totally_unknown'],
    });
    expect(badSec.isError).toBe(true);
    expect(badSec.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: {
          reason: 'section_not_found',
          unknownSections: ['totally_unknown'],
          validSections: expect.arrayContaining(['rev_practice']),
          recovery: { hint: expect.stringContaining('rev_practice') },
        },
      },
    });
    expect(textOf(badSec.content)).toContain('reason section_not_found');

    // 6. upstream_fault (non-ESMS 200 HTML)
    fetchMock.mockResolvedValueOnce(
      new Response('<html><body>Busy</body></html>', { status: 200 }),
    );
    const fault = await runToolContract(eurostatGetMethodology, { document: 'busy_doc' });
    expect(fault.isError).toBe(true);
    expect(fault.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'upstream_fault',
          retryable: false,
          recovery: { hint: expect.any(String) },
        },
      },
    });
    expect(textOf(fault.content)).toContain('reason upstream_fault');
  });

  it('renders CommonMark-safe code spans without double-escaping, linked URLs, and singular outline heading', () => {
    const outlineText = textOf(
      eurostatGetMethodology.format!({
        document: 'foo__bar_esms',
        datasetCode: 'ds__test_1_',
        title: 'Methodology_Title_',
        url: 'https://ec.europa.eu/eurostat/cache/metadata/en/_foo_.htm',
        outline: [{ id: 'sec__1', number: '1', title: 'Overview', length: 42 }],
        relatedDocuments: [{ document: 'rel__doc_', title: 'Related' }],
        annexes: [
          {
            title: 'Annex_Note_',
            url: 'https://ec.europa.eu/eurostat/cache/metadata/Annexes/_note_.pdf',
          },
        ],
      }),
    );

    expect(outlineText).toContain('**Document:** `foo__bar_esms`');
    expect(outlineText).toContain('**Dataset:** `ds__test_1_`');
    expect(outlineText).toContain(
      '**URL:** [https://ec.europa.eu/eurostat/cache/metadata/en/\\_foo\\_.htm](<https://ec.europa.eu/eurostat/cache/metadata/en/_foo_.htm>)',
    );
    expect(outlineText).toContain('## Outline (1 section)');
    expect(outlineText).not.toContain('## Outline (1 sections)');
    expect(outlineText).toContain('- `sec__1` — 1. Overview (42 chars)');
    expect(outlineText).toContain('- `rel__doc_` — Related');
    expect(outlineText).toContain('## Annexes (1)');
    expect(outlineText).toContain(
      '- [Annex_Note\\_](<https://ec.europa.eu/eurostat/cache/metadata/Annexes/_note_.pdf>)',
    );

    const sectionsText = textOf(
      eurostatGetMethodology.format!({
        document: 'a`b',
        datasetCode: '`edge`',
        title: 'Backtick Check',
        url: 'https://ec.europa.eu/eurostat/cache/metadata/en/foo__bar_.htm',
        sections: [{ id: 'sec__1', number: '1', title: 'First', content: 'Body.' }],
      }),
    );

    expect(sectionsText).toContain('**Document:** ``a`b``');
    expect(sectionsText).toContain('**Dataset:** `` `edge` ``');
    expect(sectionsText).toContain('## 1. First (`sec__1`)');

    const bunMarkdown = (globalThis as { Bun?: { markdown?: { html?: (src: string) => string } } })
      .Bun?.markdown;
    if (typeof bunMarkdown?.html === 'function') {
      const outlineHtml = bunMarkdown.html(outlineText);
      expect(outlineHtml).toContain('<code>foo__bar_esms</code>');
      expect(outlineHtml).toContain('<code>ds__test_1_</code>');
      expect(outlineHtml).toContain('<code>sec__1</code>');
      expect(outlineHtml).toContain('<code>rel__doc_</code>');
      expect(outlineHtml).toContain(
        '<a href="https://ec.europa.eu/eurostat/cache/metadata/en/_foo_.htm">https://ec.europa.eu/eurostat/cache/metadata/en/_foo_.htm</a>',
      );
      expect(outlineHtml).toContain(
        '<a href="https://ec.europa.eu/eurostat/cache/metadata/Annexes/_note_.pdf">Annex_Note_</a>',
      );
      expect(outlineHtml).not.toContain('<em>foo</em>');
      expect(outlineHtml).not.toContain('<em>Note</em>');

      const sectionsHtml = bunMarkdown.html(sectionsText);
      expect(sectionsHtml).toContain('<code>a`b</code>');
      expect(sectionsHtml).toContain('<code>`edge`</code>');
      expect(sectionsHtml).toContain('<code>sec__1</code>');
    }
  });
});
