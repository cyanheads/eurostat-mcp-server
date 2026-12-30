/**
 * @fileoverview Unit, fixture, and linear-time scaling tests for the ESMS/SIMS HTML parser.
 * @module tests/services/eurostat-methodology/esms-parser.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import {
  decodeHtmlEntities,
  extractMetadataSlugFromUrl,
  parseEsmsHtml,
} from '@/services/eurostat-methodology/esms-parser.js';

const ALLOWED_HOSTS = new Set(['ec.europa.eu']);

const readFixture = (name: string): string =>
  readFileSync(new URL(`../../fixtures/methodology/${name}`, import.meta.url), 'utf8');

const pageUrl = (slug: string): string =>
  `https://ec.europa.eu/eurostat/cache/metadata/en/${slug}.htm`;

describe('decodeHtmlEntities', () => {
  it('decodes XML predefined, HTML named, and numeric references in one pass without double-decoding', () => {
    expect(
      decodeHtmlEntities(
        'A &amp; B &lt;tag&gt; &quot;q&quot; &apos;a&apos; &nbsp; &ndash; &mdash; &euro; Caf&eacute; &#233; &#xE9; &amp;lt; &unknown;',
      ),
    ).toBe(`A & B <tag> "q" 'a'   \u2013 \u2014 \u20ac Caf\u00e9 \u00e9 \u00e9 &lt; &unknown;`);
  });

  it('keeps U+0000, lone surrogates, and out-of-range numeric entities literal', () => {
    expect(decodeHtmlEntities('&#0; &#x00; &#xD800; &#xDFFF; &#x110000;')).toBe(
      '&#0; &#x00; &#xD800; &#xDFFF; &#x110000;',
    );
  });

  it('ignores prototype-like named entity tokens safely', () => {
    expect(decodeHtmlEntities('&__proto__; &constructor; &toString;')).toBe(
      '&__proto__; &constructor; &toString;',
    );
  });
});

describe('extractMetadataSlugFromUrl', () => {
  it.each([
    ['https://ec.europa.eu/eurostat/cache/metadata/en/employ_esms.htm', 'employ_esms'],
    [
      'https://ec.europa.eu/eurostat/cache/metadata/EN/EMPLOY_SIMSLFS2_ES.htm',
      'employ_simslfs2_es',
    ],
    ['http://ec.europa.eu/eurostat/cache/metadata/en/reg_lmk_esms.htm#compar_geo', 'reg_lmk_esms'],
    ['https://ec.europa.eu/eurostat/cache/metadata/EN/sdg_01_41_esmsip2.HTM', 'sdg_01_41_esmsip2'],
  ])('accepts valid Eurostat metadata URL %s', (url, expected) => {
    expect(extractMetadataSlugFromUrl(url, ALLOWED_HOSTS)).toBe(expected);
  });

  it.each([
    'https://evil.example/eurostat/cache/metadata/en/employ_esms.htm',
    'https://ec.europa.eu.evil.example/eurostat/cache/metadata/en/employ_esms.htm',
    'https://ec.europa.eu/eurostat/cache/metadata/en/employ_esms.htm?foo=1',
    'https://ec.europa.eu/eurostat/cache/metadata/en/../en/employ_esms.htm',
    'https://ec.europa.eu/eurostat/cache/metadata/en/%2e%2e/employ_esms.htm',
    'https://ec.europa.eu/eurostat/cache/metadata/en/sub/employ_esms.htm',
    'https://ec.europa.eu/eurostat/cache/metadata/fr/employ_esms.htm',
    'https://ec.europa.eu/eurostat/cache/metadata/en/employ_esms.html',
    'https://user:pass@ec.europa.eu/eurostat/cache/metadata/en/employ_esms.htm',
    'javascript:alert(1)',
  ])('rejects invalid URL %s', (url) => {
    expect(extractMetadataSlugFromUrl(url, ALLOWED_HOSTS)).toBeUndefined();
  });
});

describe('parseEsmsHtml — real Eurostat fixtures', () => {
  it('keeps unanchored legacy subheadings under the nearest concept and separates panels', () => {
    const html = `<p class="Heading">Pesticide use in agriculture (aei_pestuse)</p>
      <table><tr><td class="Cl-Level1"><a name="stat_presDisseminated"></a>
        <table><tr><td class="Cl-Level1-NoBorder">2. Statistical presentation</td></tr></table></td></tr>
      <tr><td class="Cl-Level2"><a name="data_descr"></a>2.1. Data description</td></tr>
      <tr><td class="Cl-Content">See sub-categories below.</td></tr>
      <tr><td class="Cl-Level3">2.1.1. Main characteristics of statistics</td></tr>
      <tr><td class="Cl-Content">The outdoor vegetable survey (2015)</td></tr>
      <tr><td class="Cl-Level4">2.1.3.1. National legislation - Name</td></tr>
      <tr><td class="Cl-Content">S.I. No. 159 of 2012</td></tr>
      <tr><td class="Cl-Level1"><a name="relatedmd"></a>Related metadata</td></tr>
      <tr><td class="Cl-Content"><a href="aei_pestuse_esms.htm">EU</a></td></tr>
      <tr><td class="Cl-Level1"><a name="annexDisseminated"></a>Annexes</td></tr>
      <tr><td class="Cl-Content"><a href="../Annexes/ie.xlsx">File</a><a href="../Annexes/ie.xlsx">Dup</a></td></tr></table>`;
    const doc = parseEsmsHtml(html, 'ie', pageUrl('ie'), ALLOWED_HOSTS);
    expect(doc.outline.map((entry) => entry.id)).toEqual(['stat_pres', 'data_descr']);
    expect(doc.sectionSubtrees.get('stat_pres')).toEqual([0]);
    expect(doc.sections[0]?.content).toBe(
      'See sub-categories below.\n\n#### 2.1.1. Main characteristics of statistics\n\nThe outdoor vegetable survey (2015)\n\n#### 2.1.3.1. National legislation - Name\n\nS.I. No. 159 of 2012',
    );
    expect(doc.relatedDocuments).toEqual([{ document: 'aei_pestuse_esms', title: 'EU' }]);
    expect(doc.annexes).toEqual([
      { title: 'File', url: 'https://ec.europa.eu/eurostat/cache/metadata/Annexes/ie.xlsx' },
    ]);
  });

  it('retains plain ordinals, unit symbols and footnote marks without inferring an exponent', () => {
    const html = `<div id="detailContentDisseminated">
      <button><a class="bookm-concept" name="units"></a><h2>1. Units</h2></button>
      <p>21<sup>st</sup> m<sup>2</sup> CO<sub>2</sub> note<sup>1</sup> 10<sup>(a)</sup></p>
      <p>5<br><sup>4</sup></p></div>`;
    expect(parseEsmsHtml(html, 'units', pageUrl('units'), ALLOWED_HOSTS).sections[0]?.content).toBe(
      '21st m2 CO2 note1 10(a)\n\n5\n4',
    );
  });

  it('parses reg_lmk_esms without duplicating shortContentDisseminated and links employ_esms', () => {
    const doc = parseEsmsHtml(
      readFixture('reg_lmk_esms.htm.txt'),
      'reg_lmk_esms',
      pageUrl('reg_lmk_esms'),
      ALLOWED_HOSTS,
    );

    expect(doc.title).toContain('Regional labour market statistics');
    expect(doc.compilingAgency).toContain('Eurostat');
    expect(doc.lastUpdated).toBe('1 March 2024');
    expect(doc.outline.length).toBeGreaterThan(50);
    // No duplicate entries from shortContentDisseminated or *Disseminated anchors
    const ids = doc.outline.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.some((id) => id.endsWith('Disseminated') || id.startsWith('short'))).toBe(false);
    expect(doc.relatedDocuments).toEqual([
      {
        document: 'employ_esms',
        title: 'Employment and unemployment (Labour force survey) (employ) - employ_esms',
      },
    ]);
  });

  it('parses employ_esms compar_geo Spain passage, inline annexes, annex panel, and 36 country reports', () => {
    const doc = parseEsmsHtml(
      readFixture('employ_esms.htm.txt'),
      'employ_esms',
      pageUrl('employ_esms'),
      ALLOWED_HOSTS,
    );

    expect(doc.lastUpdated).toBe('11 December 2026');
    const comparIdx = doc.sectionSubtrees.get('compar_geo');
    expect(comparIdx).toHaveLength(1);
    const compar = doc.sections[comparIdx![0]!]!;
    expect(compar.number).toBe('15.1');
    expect(compar.content).toContain(
      'Spain: After the outbreak of the COVID crisis, Spain was including in employment persons on lay-off paid by a governmental scheme and not directly from the employer.',
    );
    expect(compar.content).toContain(
      'continues to apply this rule of job attachment for people in temporary lay-off even after 1 January 2021.',
    );

    // Parent section 15 expands to its non-empty descendants and its length equals their sum
    const coherIdx = doc.sectionSubtrees.get('coher_compar')!;
    expect(coherIdx.length).toBeGreaterThanOrEqual(4);
    const coherOutline = doc.outline.find((entry) => entry.id === 'coher_compar')!;
    const sumLen = coherIdx.reduce((sum, idx) => sum + doc.sections[idx]!.content.length, 0);
    expect(coherOutline.length).toBe(sumLen);

    // Related docs include both relatedmdDisseminated and national reports, excluding self
    expect(doc.relatedDocuments.some((r) => r.document === 'employ_esms')).toBe(false);
    expect(doc.relatedDocuments.some((r) => r.document === 'lfsa_esms')).toBe(true);
    expect(doc.relatedDocuments.some((r) => r.document === 'employ_simslfs2_es')).toBe(true);
    expect(doc.relatedDocuments.some((r) => r.document === 'employ_esqrs_uk')).toBe(true);

    // Annexes include both the annexDisseminated webpage and inline compar_geo Word docs
    expect(doc.annexes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: 'http://ec.europa.eu/eurostat/statistics-explained/index.php/EU_labour_force_survey',
        }),
        expect.objectContaining({
          url: 'https://ec.europa.eu/eurostat/cache/metadata/Annexes/employ_esms_an_1.doc',
        }),
        expect.objectContaining({
          url: 'https://ec.europa.eu/eurostat/cache/metadata/Annexes/employ_esms_an_3.docx',
        }),
      ]),
    );
  });

  it('parses une_rt_m_esms rev_practice Spain Census 2021 revision and annex + footnote panels', () => {
    const doc = parseEsmsHtml(
      readFixture('une_rt_m_esms.htm.txt'),
      'une_rt_m_esms',
      pageUrl('une_rt_m_esms'),
      ALLOWED_HOSTS,
    );

    const revIdx = doc.sectionSubtrees.get('rev_practice')!;
    expect(revIdx).toHaveLength(1);
    const rev = doc.sections[revIdx[0]!]!;
    expect(rev.number).toBe('17.2');
    expect(rev.content).toContain(
      'Spain: data revised from January 2021 to December 2023 due to Census 2021 revisions, published on 3 May 2024.',
    );

    expect(doc.annexes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          url: 'https://ec.europa.eu/eurostat/cache/metadata/Annexes/une_rt_m_esms_an_1.pdf',
        }),
        expect.objectContaining({
          url: 'https://ec.europa.eu/eurostat/cache/metadata/Annexes/une_rt_m_esms_an_footnote.xlsx',
        }),
      ]),
    );
  });

  it('parses ef_sims 4-level hierarchy, GFM tables, inline + footnote annexes, and 29 country reports', () => {
    const doc = parseEsmsHtml(
      readFixture('ef_sims.htm.txt'),
      'ef_sims',
      pageUrl('ef_sims'),
      ALLOWED_HOSTS,
    );

    const maxDepth = Math.max(
      ...doc.outline.map((entry) => (entry.number ? entry.number.split('.').length : 0)),
    );
    expect(maxDepth).toBe(4);
    expect(doc.relatedDocuments).toHaveLength(29);
    expect(doc.relatedDocuments.some((r) => r.document === 'ef_simsif23_es')).toBe(true);
    expect(doc.annexes).toHaveLength(6);
    expect(doc.annexes.some((a) => a.url.endsWith('/Annexes/ef_sims_an_Footnote.xlsx'))).toBe(true);
    expect(doc.annexes.some((a) => a.url.endsWith('/Annexes/ef_sims_an_4.xlsx'))).toBe(true);
    expect(doc.sections.some((s) => s.content.includes('| --- |'))).toBe(true);
    // 1x1 image-wrapper table is unwrapped to a direct markdown image
    expect(doc.sections.some((s) => s.content.includes('![ef_sims_img33.PNG]('))).toBe(true);
  });

  it('parses sdg_01_41_esmsip2 without shortContentDisseminated, expanding empty compar_geo parent 6.2 and bare text', () => {
    const doc = parseEsmsHtml(
      readFixture('sdg_01_41_esmsip2.htm.txt'),
      'sdg_01_41_esmsip2',
      pageUrl('sdg_01_41_esmsip2'),
      ALLOWED_HOSTS,
    );

    // Footer headings outside detailContentDisseminated never leak into outline
    expect(doc.outline.some((entry) => entry.title === 'Need help?')).toBe(false);
    expect(doc.outline.some((entry) => entry.title === 'Follow us')).toBe(false);

    // Empty intermediate <h3> parent 6.2 (compar_geo) expands to 6.2.1 and 6.2.2
    const comparSubtree = doc.sectionSubtrees.get('compar_geo')!.map((i) => doc.sections[i]!);
    expect(comparSubtree.map((s) => ({ id: s.id, number: s.number }))).toEqual([
      { id: 'compar_geo_grade', number: '6.2.1' },
      { id: 'compar_geo_comment', number: '6.2.2' },
    ]);
    expect(comparSubtree[0]!.content).toBe('All EU MS');
    expect(comparSubtree[1]!.content).toContain('Data are comparable between all EU Member States');

    // Bare post-</h3> text (`</h3>> 10 years`) preserved faithfully
    const timeGrade = doc.sectionSubtrees.get('coverage_time_grade')!.map((i) => doc.sections[i]!);
    expect(timeGrade[0]!.content).toBe('> 10 years');
    expect(doc.relatedDocuments).toEqual([expect.objectContaining({ document: 'ilc_sieusilc' })]);
  });

  it('parses national SIMS (6-level nesting, own intro + children) and ESQRS (omits absent lastUpdated, rowspan/colspan tables)', () => {
    const es = parseEsmsHtml(
      readFixture('employ_simslfs2_es.htm.txt'),
      'employ_simslfs2_es',
      pageUrl('employ_simslfs2_es'),
      ALLOWED_HOSTS,
    );
    expect(es.compilingAgency).toBe('[ES1] National Institute for Statistics (INE) (Spain)');
    expect(es.lastUpdated).toBe('27 January 2026');
    expect(es.relatedDocuments).toEqual([
      { document: 'employ_esms', title: 'European metadata (Eurostat)' },
    ]);
    // 6-level dotted numbering preserved (e.g., 13.3.3.1.2.1)
    expect(es.outline.some((entry) => entry.number.split('.').length === 6)).toBe(true);
    // Parent section with own intro text AND children returns both in document order
    const statPres = es.sectionSubtrees.get('stat_pres')!.map((i) => es.sections[i]!);
    expect(statPres[0]!.id).toBe('stat_pres');
    expect(statPres[1]!.number).toBe('3.1');
    // Empty section 19 (Comment) omitted from outline
    expect(es.outline.some((entry) => entry.id === 'comment_dset')).toBe(false);

    const uk = parseEsmsHtml(
      readFixture('employ_esqrs_uk.htm.txt'),
      'employ_esqrs_uk',
      pageUrl('employ_esqrs_uk'),
      ALLOWED_HOSTS,
    );
    expect(uk.compilingAgency).toBe('Office for National Statistics');
    expect(uk.lastUpdated).toBeUndefined();
    expect(uk.relatedDocuments).toEqual([
      { document: 'employ_esms', title: 'European metadata (Eurostat)' },
    ]);
    // Empty leaf 1.8 (contact_fax) omitted from outline
    expect(uk.outline.some((entry) => entry.id === 'contact_fax')).toBe(false);
    // Rowspan/colspan table rendered as aligned GFM pipe table
    const sampling = uk.sectionSubtrees.get('sampling_err')!.map((i) => uk.sections[i]!);
    expect(sampling[0]!.content).toContain('| Publication thresholds | | | |');
    expect(sampling[0]!.content).toContain('| --- | --- | --- | --- |');
    expect(sampling[0]!.content).toContain('4000 grossed up persons');
  });

  it('parses nrg_bal_esms live alternate template (button > span + h6 subsections) (#139)', () => {
    const doc = parseEsmsHtml(
      readFixture('nrg_bal_esms.htm.txt'),
      'nrg_bal_esms',
      pageUrl('nrg_bal_esms'),
      ALLOWED_HOSTS,
    );

    expect(doc.title).toBe('Energy balances (nrg_bal)');
    expect(doc.compilingAgency).toBe('European Commission - Eurostat');
    expect(doc.lastUpdated).toBe('3 February 2025');
    expect(doc.outline.length).toBeGreaterThan(50);

    const ids = doc.outline.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.some((id) => id.endsWith('Disseminated') || id.startsWith('short'))).toBe(false);

    // Top-level button > span parent expands to h6 subsections with exact character-count sum
    const contactIdx = doc.sectionSubtrees.get('contact')!;
    expect(contactIdx.length).toBeGreaterThanOrEqual(5);
    const contactOutline = doc.outline.find((entry) => entry.id === 'contact')!;
    expect(contactOutline.number).toBe('1');
    expect(contactOutline.title).toBe('Contact');
    const sumLen = contactIdx.reduce((sum, idx) => sum + doc.sections[idx]!.content.length, 0);
    expect(contactOutline.length).toBe(sumLen);

    const orgIdx = doc.sectionSubtrees.get('contact_organisation')!;
    expect(orgIdx).toHaveLength(1);
    const org = doc.sections[orgIdx[0]!]!;
    expect(org.number).toBe('1.1');
    expect(org.title).toBe('Contact organisation');
    expect(org.content).toBe('European Commission - Eurostat');

    expect(doc.relatedDocuments).toEqual([
      expect.objectContaining({ document: 'nrg_quant_esms' }),
      expect.objectContaining({ document: 'nrg_cb_esms' }),
    ]);
    expect(doc.annexes).toEqual([]);
  });
});

describe('parseEsmsHtml — synthetic edge cases', () => {
  it('handles nested lists, h4 body subheadings, entities after tag scan, fallback <title>, and self-link filtering', () => {
    const html = `<!DOCTYPE html><html><head><title>Fallback Title</title><script>var x="<div>";</script></head><body>
      <div id="detailContentDisseminated">
        <button><a class="bookm-concept" name="sec_a"></a><a class="bookm-concept" name="sec_aDisseminated"></a><h2><span>1. Overview</span><svg><title>arrow</title></svg></h2></button>
        <div class="panel">
          <p>Literal &lt;script&gt; &amp; NBSP:\u00A0ok\u202Fhere.</p>
          <h4>Body Heading</h4>
          <ul>
            <li>Parent A
              <ol>
                <li>Sub one</li>
                <li>Sub two</li>
              </ol>
            </li>
            <li>Parent B with <a href="javascript:alert(1)">unsafe</a> and <a href="../Annexes/note.pdf">Safe Note</a></li>
          </ul>
          <p class="annexesHead">Annexes:<br><a href="../Annexes/inline.pdf">Inline PDF</a></p>
        </div>
        <button><a class="bookm-concept" name="relatedmdDisseminated"></a><h2><span>Related metadata</span></h2></button>
        <div class="panel">
          <a href="https://ec.europa.eu/eurostat/cache/metadata/EN/sample_doc.htm">Self link</a>
          <a href="https://ec.europa.eu/eurostat/cache/metadata/EN/other_doc.htm">Other doc</a>
        </div>
      </div>
      <div id="shortContentDisseminated">
        <a class="bookm-concept" name="shortsec_aDisseminated"></a><h2><span>1. Duplicate</span></h2>
        <div class="panel"><p>Ignored summary</p></div>
      </div>
    </body></html>`;

    const doc = parseEsmsHtml(html, 'sample_doc', pageUrl('sample_doc'), ALLOWED_HOSTS);
    expect(doc.title).toBe('Fallback Title');
    expect(doc.compilingAgency).toBeUndefined();
    expect(doc.lastUpdated).toBeUndefined();
    expect(doc.outline).toHaveLength(1);
    const body = doc.sections[0]!.content;
    expect(body).toContain('Literal <script> & NBSP: ok here.');
    expect(body).toContain('#### Body Heading');
    expect(body).toContain(
      '- Parent A\n  1. Sub one\n  2. Sub two\n- Parent B with unsafe and [Safe Note](https://ec.europa.eu/eurostat/cache/metadata/Annexes/note.pdf)',
    );
    expect(body).not.toContain('javascript:');
    expect(doc.relatedDocuments).toEqual([{ document: 'other_doc', title: 'Other doc' }]);
    expect(doc.annexes).toEqual([
      {
        title: 'Inline PDF',
        url: 'https://ec.europa.eu/eurostat/cache/metadata/Annexes/inline.pdf',
      },
    ]);
  });

  it('generalizes h3-h6 bookm-concept subsections and button-without-h2 panels while preserving body h4-h6 subheadings', () => {
    const html = `<!DOCTYPE html><html><head><title>Alt Template</title></head><body>
      <div id="detailContentDisseminated">
        <button type="button"><a class="bookm-concept" name="sec_main"></a><a class="bookm-concept" name="sec_mainDisseminated"></a>
          <div><span>1. Main section</span><svg><title>ignored arrow</title></svg></div>
        </button>
        <div class="panel">
          <h4><a class="bookm-concept" name="sub_h4"></a>1.1. Sub H4</h4>
          <p>H4 subsection text.</p>
          <h4>Inline H4 Heading</h4>
          <p>After inline h4.</p>
          <h5><a class="bookm-concept" name="sub_h5"></a>1.2. Sub H5</h5>
          <h5>Inline H5 Heading</h5>
          <p>After inline h5.</p>
          <h6><a class="bookm-concept" name="sub_h6"></a>1.3. Sub H6</h6>
          <h6>Inline H6 Heading</h6>
          <p>After inline h6.</p>
        </div>
        <button type="button"><a class="bookm-concept" name="relatedmdDisseminated"></a>
          <div><span>Related metadata</span><svg><title>arrow</title></svg></div>
        </button>
        <div class="panel">
          <a href="https://ec.europa.eu/eurostat/cache/metadata/en/rel_alt.htm">Related Alt</a>
        </div>
        <button type="button"><a class="bookm-concept" name="annexDisseminated"></a>
          <div><span>Annexes</span></div>
        </button>
        <div class="panel">
          <a href="../Annexes/alt.pdf">Alt Annex</a>
        </div>
      </div>
    </body></html>`;

    const doc = parseEsmsHtml(html, 'alt_doc', pageUrl('alt_doc'), ALLOWED_HOSTS);
    expect(doc.outline.map((e) => ({ id: e.id, number: e.number, title: e.title }))).toEqual([
      { id: 'sec_main', number: '1', title: 'Main section' },
      { id: 'sub_h4', number: '1.1', title: 'Sub H4' },
      { id: 'sub_h5', number: '1.2', title: 'Sub H5' },
      { id: 'sub_h6', number: '1.3', title: 'Sub H6' },
    ]);
    expect(doc.sectionSubtrees.get('sec_main')).toEqual([0, 1, 2]);
    expect(doc.sections[0]!.content).toBe(
      'H4 subsection text.\n\n#### Inline H4 Heading\n\nAfter inline h4.',
    );
    expect(doc.sections[1]!.content).toBe('#### Inline H5 Heading\n\nAfter inline h5.');
    expect(doc.sections[2]!.content).toBe('#### Inline H6 Heading\n\nAfter inline h6.');
    expect(doc.relatedDocuments).toEqual([{ document: 'rel_alt', title: 'Related Alt' }]);
    expect(doc.annexes).toEqual([
      { title: 'Alt Annex', url: 'https://ec.europa.eu/eurostat/cache/metadata/Annexes/alt.pdf' },
    ]);
  });

  it('separates adjacent block elements inside list items and protects bare-URL links as CommonMark autolinks', () => {
    const html = `<!DOCTYPE html><html><head><title>Blocks & Links</title></head><body>
      <div id="detailContentDisseminated">
        <button><a class="bookm-concept" name="sec_a"></a><h2>1. Blocks</h2></button>
        <div class="panel">
          <ul>
            <li><p>First paragraph.</p><p>Second paragraph.</p></li>
            <li><div>Alpha div.</div><div>Beta div.</div></li>
            <li><blockquote>Quote one.</blockquote><blockquote>Quote two.</blockquote></li>
          </ul>
          <p>See <a href="https://ec.europa.eu/eurostat/_foo_.htm">https://ec.europa.eu/eurostat/_foo_.htm</a> for details.</p>
        </div>
      </div>
    </body></html>`;

    const doc = parseEsmsHtml(html, 'blocks_doc', pageUrl('blocks_doc'), ALLOWED_HOSTS);
    const body = doc.sections[0]!.content;
    expect(body).toContain('- First paragraph. Second paragraph.');
    expect(body).toContain('- Alpha div. Beta div.');
    expect(body).toContain('- Quote one. Quote two.');
    expect(body).toContain('See <https://ec.europa.eu/eurostat/_foo_.htm> for details.');
  });

  it('detaches parsed strings from raw HTML so caching does not pin multi-megabyte source buffers', () => {
    const runtimeGlobals = globalThis as {
      Bun?: { gc?: (sync?: boolean) => void };
      gc?: () => void;
    };
    const bunGc = runtimeGlobals.Bun?.gc;
    const nodeGc = runtimeGlobals.gc;
    const forceGc =
      typeof bunGc === 'function'
        ? () => {
            bunGc(true);
            bunGc(true);
          }
        : typeof nodeGc === 'function'
          ? () => {
              nodeGc();
              nodeGc();
            }
          : undefined;

    // Isolate source retention from comment count, measured separately by the CPU scaling test.
    const buildPadded = (slug: string, padBytes: number): string =>
      `<!DOCTYPE html><html><head><title>Eurostat Reference Methodology Document ${slug}</title></head><body><div id="shortContentDisseminated"><!--${'x'.repeat(padBytes)}--></div><div id="detailContentDisseminated"><button><a class="bookm-concept" name="statistical_presentation_overview"></a><h2>1. Statistical presentation overview ${slug}</h2></button><div class="panel"><p>Detailed statistical methodology body paragraph for ${slug} exceeding sliced-string thresholds.</p></div></div></body></html>`;

    // Warm up and verify Map preservation regardless of GC exposure
    const warmed = parseEsmsHtml(
      buildPadded('warm', 1_000),
      'warm',
      pageUrl('warm'),
      ALLOWED_HOSTS,
    );
    expect(warmed.sectionSubtrees).toBeInstanceOf(Map);
    expect(warmed.sectionSubtrees.get('statistical_presentation_overview')).toEqual([0]);

    if (!forceGc) return;

    forceGc();
    const beforeMb = process.memoryUsage().heapUsed / (1024 * 1024);
    const docs = [];
    for (let i = 0; i < 20; i++) {
      const slug = `heap_${i}`;
      docs.push(parseEsmsHtml(buildPadded(slug, 2_500_000), slug, pageUrl(slug), ALLOWED_HOSTS));
    }
    forceGc();
    const afterMb = process.memoryUsage().heapUsed / (1024 * 1024);
    // Keep `docs` alive past measurement; 20 x 2.5 MB = 50 MB raw HTML vs <1 MB parsed strings
    expect(docs.reduce((sum, d) => sum + d.sections.length, 0)).toBe(20);
    expect(afterMb - beforeMb).toBeLessThan(15);
  });

  it('rejects non-ESMS HTTP 200 HTML as a non-retryable upstream_fault', () => {
    for (const badHtml of [
      '<html><head><title>Maintenance</title></head><body><h1>Service busy</h1></body></html>',
      '<table><tr><td class="Cl-Level1"><a name="busy"></a>Try later</td></tr></table>',
      '<html><body><div id="detailContentDisseminated"><p>No concept anchors here</p></div></body></html>',
    ]) {
      let thrown: unknown;
      try {
        parseEsmsHtml(badHtml, 'employ_esms', pageUrl('employ_esms'), ALLOWED_HOSTS);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_fault', document: 'employ_esms', retryable: false },
      });
    }
  });
});

describe('parseEsmsHtml — linear-time CPU scaling', () => {
  const wrapEsms = (body: string): string =>
    `<!DOCTYPE html><html><head><title>T</title></head><body><div id="detailContentDisseminated"><button><a class="bookm-concept" name="sec_a"></a><h2><span>1. Section</span></h2></button><div class="panel">${body}</div></div></body></html>`;

  const expectSubOk = (doc: ReturnType<typeof parseEsmsHtml>) => {
    expect(doc.outline).toEqual([
      { id: 'sec_a', number: '1', title: 'Section', length: 2 },
      { id: 'sub_a', number: '1.1', title: 'Sub', length: 2 },
    ]);
    expect(doc.sections).toEqual([{ id: 'sub_a', number: '1.1', title: 'Sub', content: 'ok' }]);
  };

  it.each([
    {
      name: 'repeated unclosed container tags',
      build: (n: number) => wrapEsms('<div class="x" '.repeat(n)),
      assertDoc: (doc: ReturnType<typeof parseEsmsHtml>, n: number) => {
        expect(doc.outline).toEqual([
          { id: 'sec_a', number: '1', title: 'Section', length: 15 * n - 1 },
        ]);
        expect(doc.sections).toHaveLength(1);
        expect(doc.sections[0]?.content.startsWith('<div class="x" ')).toBe(true);
        expect(doc.sections[0]?.content.length).toBe(15 * n - 1);
      },
    },
    {
      name: 'nested table tags',
      build: (n: number) => wrapEsms(`${'<table'.repeat(n)}${'>'.repeat(n)}`),
      assertDoc: (doc: ReturnType<typeof parseEsmsHtml>, n: number) => {
        const expectedLen = 7 * (n - 1);
        expect(doc.outline).toEqual([
          { id: 'sec_a', number: '1', title: 'Section', length: expectedLen },
        ]);
        expect(doc.sections).toHaveLength(1);
        expect(doc.sections[0]?.content.startsWith('<table')).toBe(true);
        expect(doc.sections[0]?.content.endsWith('>')).toBe(true);
        expect(doc.sections[0]?.content.length).toBe(expectedLen);
      },
    },
    {
      name: 'repeated closed comments in the summary before the detail block',
      build: (n: number) =>
        `<div id="shortContentDisseminated">${'<!-- pad -->'.repeat(n)}</div>${wrapEsms('<p>ok</p>')}`,
      assertDoc: (doc: ReturnType<typeof parseEsmsHtml>) => {
        expect(doc.sections).toEqual([
          { id: 'sec_a', number: '1', title: 'Section', content: 'ok' },
        ]);
      },
    },
    {
      name: 'repeated unclosed comments',
      build: (n: number) => wrapEsms('<!-- '.repeat(n)),
      assertDoc: (doc: ReturnType<typeof parseEsmsHtml>, n: number) => {
        expect(doc.outline).toEqual([
          { id: 'sec_a', number: '1', title: 'Section', length: 5 * n - 1 },
        ]);
        expect(doc.sections).toHaveLength(1);
        expect(doc.sections[0]?.content.startsWith('<!-- ')).toBe(true);
        expect(doc.sections[0]?.content.length).toBe(5 * n - 1);
      },
    },
    {
      name: 'long heading title attribute',
      build: (n: number) =>
        wrapEsms(
          `<h3 title="${'a'.repeat(n)}"><a class="bookm-concept" name="sub_a"></a>1.1. Sub</h3><p>ok</p>`,
        ),
      assertDoc: (doc: ReturnType<typeof parseEsmsHtml>) => expectSubOk(doc),
    },
    {
      name: 'repeated unclosed quotes',
      build: (n: number) => wrapEsms('<a href="https://e.eu'.repeat(n)),
      assertDoc: (doc: ReturnType<typeof parseEsmsHtml>, n: number) => {
        expect(doc.outline).toEqual([
          { id: 'sec_a', number: '1', title: 'Section', length: 21 * n },
        ]);
        expect(doc.sections).toHaveLength(1);
        expect(doc.sections[0]?.content.startsWith('<a href="https://e.eu')).toBe(true);
        expect(doc.sections[0]?.content.length).toBe(21 * n);
      },
    },
    {
      name: 'long line ending in newline',
      build: (n: number) => wrapEsms(`<p>${'§1 x'.repeat(n)}\ny</p>`),
      assertDoc: (doc: ReturnType<typeof parseEsmsHtml>, n: number) => {
        expect(doc.outline).toEqual([
          { id: 'sec_a', number: '1', title: 'Section', length: 4 * n + 2 },
        ]);
        expect(doc.sections).toHaveLength(1);
        expect(doc.sections[0]?.content.startsWith('§1 x')).toBe(true);
        expect(doc.sections[0]?.content.endsWith('§1 x y')).toBe(true);
        expect(doc.sections[0]?.content.length).toBe(4 * n + 2);
      },
    },
    {
      name: 'crlf whitespace sequence',
      build: (n: number) => wrapEsms(`<p>${'  \r\n'.repeat(n)}end</p>`),
      assertDoc: (doc: ReturnType<typeof parseEsmsHtml>) => {
        expect(doc.outline).toEqual([{ id: 'sec_a', number: '1', title: 'Section', length: 3 }]);
        expect(doc.sections).toEqual([
          { id: 'sec_a', number: '1', title: 'Section', content: 'end' },
        ]);
      },
    },
    {
      name: 'button-span and h6 alternate template',
      build: (n: number) =>
        `<!DOCTYPE html><html><head><title>T</title></head><body><div id="detailContentDisseminated"><button><a class="bookm-concept" name="sec_a"></a><div><span>1. Section</span></div></button><div class="panel"><h6 title="${'a'.repeat(n)}"><a class="bookm-concept" name="sub_a"></a>1.1. Sub</h6><p>ok</p></div></div></body></html>`,
      assertDoc: (doc: ReturnType<typeof parseEsmsHtml>) => expectSubOk(doc),
    },
  ])(
    'scales linearly across 64x growth for $name',
    ({ name, build, assertDoc }) => {
      const measureBestUs = (fn: () => void, runs = 5): number => {
        let best = Number.POSITIVE_INFINITY;
        for (let run = 0; run < runs; run++) {
          const start = process.threadCpuUsage();
          fn();
          const delta = process.threadCpuUsage(start);
          const total = delta.user + delta.system;
          if (total < best) best = total;
        }
        return best;
      };

      const url = pageUrl('scale_test');
      const runOnce = (html: string) => parseEsmsHtml(html, 'scale_test', url, ALLOWED_HOSTS);

      const baseSize = 5_000;
      const sizes = [10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
      const baseInput = build(baseSize);
      assertDoc(runOnce(baseInput), baseSize);

      // Warm up JIT / TurboFan past optimizing tiers before measuring.
      for (let w = 0; w < 25; w++) runOnce(baseInput);

      let maxSpanRatio = Number.POSITIVE_INFINITY;
      const maxSize = sizes.at(-1)!;

      for (const size of sizes) {
        const largeInput = build(size);
        assertDoc(runOnce(largeInput), size);
        const scale = size / baseSize;
        const baseReps = 3;
        const baseUs = Math.max(
          measureBestUs(() => {
            for (let r = 0; r < baseReps; r++) runOnce(baseInput);
          }, 3) / baseReps,
          1,
        );
        const largeUs = measureBestUs(() => {
          runOnce(largeInput);
        }, 3);
        const ratio = largeUs / baseUs;
        const stepCap = Math.max(16, scale * 4);
        expect(ratio, `${name} at ${size} (${scale}x)`).toBeLessThan(stepCap);
        expect(largeUs, `${name} at ${size} absolute CPU (us)`).toBeLessThan(1_000_000);
        if (size === maxSize) maxSpanRatio = ratio;
      }

      expect(maxSpanRatio, `${name} 64x span ratio`).toBeLessThan(256);
    },
    0,
  );
});
