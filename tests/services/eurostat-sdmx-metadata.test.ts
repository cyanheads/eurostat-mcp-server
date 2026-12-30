/**
 * @fileoverview Unit tests for dataset-scoped SDMX metadata parsing.
 * @module tests/services/eurostat-sdmx-metadata.test
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  extractReplacementDataset,
  normalizeDescriptionHtml,
  parseSdmxConstraint,
  parseSdmxDataflowStatus,
  parseSdmxDatasetMetadata,
} from '@/services/eurostat-data/sdmx-metadata.js';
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
  COMEXT_IMPORTANT_NOTICE_XML,
  dataflowWith,
  HICP_MANR_DESCRIPTION_XML,
  HICP_MANR_NOTES_XML,
  HICP_MINR_DESCRIPTION_XML,
  MAR_V_EST_NOTES_XML,
  UNE_FOOTNOTE_XML,
} from '../fixtures/eurostat-sdmx-descriptions.js';
import {
  GDP_DOI_ANNOTATION,
  SDMX_CONSTRAINT_XML,
  SDMX_DATAFLOW_XML,
} from '../fixtures/eurostat-sdmx-metadata.js';

describe('parseSdmxConstraint', () => {
  it('scopes codes to the named flow and preserves the dataflow fallback for missing lists', () => {
    expect(() => parseSdmxConstraint(SDMX_CONSTRAINT_XML, 'other')).toThrow(/other/);
    expect(() =>
      parseSdmxConstraint(SDMX_CONSTRAINT_XML.slice(0, -20), 'earn_ses_annual'),
    ).toThrow();
    const codes = parseSdmxConstraint(SDMX_CONSTRAINT_XML, 'earn_ses_annual');
    expect(codes.get('geo')).toContain('DE111');
    codes.delete('unit');
    const { valuesByDimension } = parseSdmxDatasetMetadata(
      SDMX_DATAFLOW_XML,
      codes,
      'earn_ses_annual',
    );
    expect(valuesByDimension.unit?.[0]).toEqual({ code: 'U01', label: 'Euro & national currency' });
  });
});

describe('parseSdmxDatasetMetadata', () => {
  it('keeps ESMS metadata when the selected dataflow has no DOI (characterization)', () => {
    const { meta } = parseSdmxDatasetMetadata(
      SDMX_DATAFLOW_XML,
      SDMX_CONSTRAINT_XML,
      'earn_ses_annual',
    );
    expect(meta).not.toHaveProperty('doi');
    expect(meta.metadataUrl).toBe('https://example.test/earn_ses_esms.htm');
  });

  it('reads the DOI notation inside the selected dataflow’s escaped annotation title', () => {
    const dataflow = SDMX_DATAFLOW_XML.replace('EARN_SES_ANNUAL', 'NAMA_10_GDP')
      .replace('<c:Annotations>', `<c:Annotations>${GDP_DOI_ANNOTATION}`)
      .replace(
        '<s:Dataflows>',
        '<s:Dataflows><s:Dataflow id="other"><c:Annotations>' +
          GDP_DOI_ANNOTATION.replace('>10.2908/NAMA_10_GDP', '>10.2908/OTHER') +
          '</c:Annotations></s:Dataflow>',
      );
    expect(
      parseSdmxDatasetMetadata(dataflow, SDMX_CONSTRAINT_XML, 'nama_10_gdp').meta,
    ).toHaveProperty('doi', '10.2908/NAMA_10_GDP');
  });

  it.each([
    GDP_DOI_ANNOTATION.replace('&lt;/adms:Identifier>', ''),
    GDP_DOI_ANNOTATION.replace('>10.2908/NAMA_10_GDP', '>'),
    GDP_DOI_ANNOTATION.replace('>10.2908/NAMA_10_GDP', '>unusable'),
    GDP_DOI_ANNOTATION.replaceAll('skos:notation', 'skos:other'),
  ])('omits malformed, missing or unusable notation without losing ESMS metadata', (annotation) => {
    const dataflow = SDMX_DATAFLOW_XML.replace('<c:Annotations>', `<c:Annotations>${annotation}`);
    const { meta } = parseSdmxDatasetMetadata(dataflow, SDMX_CONSTRAINT_XML, 'earn_ses_annual');
    expect(meta).not.toHaveProperty('doi');
    expect(meta.metadataUrl).toBe('https://example.test/earn_ses_esms.htm');
  });

  it('combines the dataflow descendants and content constraint without losing time values', () => {
    const parsed = parseSdmxDatasetMetadata(
      SDMX_DATAFLOW_XML,
      SDMX_CONSTRAINT_XML,
      'earn_ses_annual',
    );

    expect(parsed.meta).toMatchObject({
      code: 'earn_ses_annual',
      label: 'Structure of earnings survey: annual earnings',
      obsCount: 6_160_543,
      timeRange: { start: '2002', end: '2022' },
      lastUpdated: '2026-02-09T23:00:00+0100',
      metadataUrl: 'https://example.test/earn_ses_esms.htm',
    });
    expect(parsed.meta.dimensions.map(({ code }) => code)).toEqual(['freq', 'unit', 'geo', 'time']);

    const unit = parsed.meta.dimensions.find(({ code }) => code === 'unit');
    expect(unit?.valuesCount).toBe(11);
    expect(unit?.sampleValues).toHaveLength(10);
    expect(unit?.sampleValues?.[0]).toEqual({ code: 'U01', label: 'Euro & national currency' });

    const time = parsed.meta.dimensions.find(({ code }) => code === 'time');
    expect(time?.valuesCount).toBe(6);
    expect(time?.sampleValues?.map(({ code }) => code)).toEqual([
      '2002',
      '2006',
      '2010',
      '2014',
      '2018',
      '2022',
    ]);
    expect(parsed.valuesByDimension.geo?.map(({ code }) => code)).toEqual([
      'EU27_2020',
      'EA20',
      'DE',
      'FR',
      'DE1',
      'DE11',
      'DE111',
    ]);
    expect(parsed.geoLevelsByCode).toMatchObject({
      EU27_2020: 'aggregate',
      EA20: 'aggregate',
      DE: 'country',
      DE1: 'nuts1',
      DE11: 'nuts2',
      DE111: 'nuts3',
    });
  });

  it('lists a geo code whose LEVEL is OTH, 5 or absent, and gives it no level (#99)', () => {
    const parsed = parseSdmxDatasetMetadata(
      DATAFLOW_WITH_UNMAPPED_LEVELS_XML,
      CONSTRAINT_WITH_UNMAPPED_LEVELS_XML,
      'earn_ses_annual',
    );
    expect(parsed.valuesByDimension.geo?.slice(-3)).toEqual(UNMAPPED_GEO_CODES);
    expect(parsed.meta.dimensions.find(({ code }) => code === 'geo')?.valuesCount).toBe(10);
    for (const { code } of UNMAPPED_GEO_CODES) {
      expect(parsed.geoLevelsByCode).not.toHaveProperty(code);
    }
    expect(Object.keys(parsed.geoLevelsByCode)).toHaveLength(7);
  });

  it('keeps absent or unparseable annotations absent from the public contract', () => {
    const withoutAnnotations = SDMX_DATAFLOW_XML.replace(
      /<c:Annotations>[\s\S]*?<\/c:Annotations>/,
      '',
    );
    const absent = parseSdmxDatasetMetadata(
      withoutAnnotations,
      SDMX_CONSTRAINT_XML,
      'earn_ses_annual',
    ).meta;
    expect(absent.obsCount).toBeUndefined();
    expect(absent.timeRange).toEqual({});
    expect(absent.lastUpdated).toBeUndefined();
    expect(absent.metadataUrl).toBeUndefined();

    const unparseable = parseSdmxDatasetMetadata(
      SDMX_DATAFLOW_XML.replace('>6160543<', '>not-a-number<'),
      SDMX_CONSTRAINT_XML,
      'earn_ses_annual',
    ).meta;
    expect(unparseable.obsCount).toBeUndefined();
  });

  it('distinguishes a reported zero count and a single reported period bound', () => {
    const dataflow = SDMX_DATAFLOW_XML.replace('>6160543<', '>0<').replace(
      /<c:Annotation><c:AnnotationTitle>2022<\/c:AnnotationTitle><c:AnnotationType>OBS_PERIOD_OVERALL_LATEST<\/c:AnnotationType><\/c:Annotation>/,
      '',
    );
    const meta = parseSdmxDatasetMetadata(dataflow, SDMX_CONSTRAINT_XML, 'earn_ses_annual').meta;
    expect(meta.obsCount).toBe(0);
    expect(meta.timeRange).toEqual({ start: '2002' });
  });

  it('keeps an unenumerated dimension measurable as unknown rather than zero', () => {
    const withoutTimeEnumeration = parseSdmxDatasetMetadata(
      SDMX_DATAFLOW_XML,
      SDMX_CONSTRAINT_XML.replace(/<c:KeyValue id="TIME_PERIOD">[\s\S]*?<\/c:KeyValue>/, ''),
      'earn_ses_annual',
    );
    const time = withoutTimeEnumeration.meta.dimensions.find(({ code }) => code === 'time');

    expect(time?.valuesCount).toBeUndefined();
    expect(time?.sampleValues).toBeUndefined();
    expect(withoutTimeEnumeration.valuesByDimension.time).toEqual([]);
  });

  it('decodes entities and character references in text and attribute values', () => {
    const dataflow = SDMX_DATAFLOW_XML.replace(
      'Euro &amp; national currency',
      'Caf&#233; &#xE9;&#Xe9; &lt;5&gt; &quot;q&quot; &apos;a&apos; &AMP; &amp;lt; &unknown;',
    )
      .replace('<s:Code id="U01">', '<s:Code id="U&#x30;1">')
      .replace('earn_ses_esms.htm', 'earn_ses_esms.htm?a=1&amp;b=2');
    const parsed = parseSdmxDatasetMetadata(dataflow, SDMX_CONSTRAINT_XML, 'earn_ses_annual');

    expect(parsed.valuesByDimension.unit?.[0]).toEqual({
      code: 'U01',
      label: `Café éé <5> "q" 'a' & &lt; &unknown;`,
    });
    expect(parsed.meta.metadataUrl).toBe('https://example.test/earn_ses_esms.htm?a=1&b=2');
  });

  it('keeps a character reference past U+10FFFF as written rather than failing the parse', () => {
    const dataflow = SDMX_DATAFLOW_XML.replace('Euro &amp; national currency', 'Euro &#x110000;');
    const parsed = parseSdmxDatasetMetadata(dataflow, SDMX_CONSTRAINT_XML, 'earn_ses_annual');
    expect(parsed.valuesByDimension.unit?.[0]).toEqual({ code: 'U01', label: 'Euro &#x110000;' });
  });

  it('omits description and notes when the dataflow carries neither (characterization)', () => {
    const { meta } = parseSdmxDatasetMetadata(
      SDMX_DATAFLOW_XML,
      SDMX_CONSTRAINT_XML,
      'earn_ses_annual',
    );
    expect(meta).not.toHaveProperty('description');
    expect(meta).not.toHaveProperty('notes');
  });

  it('extracts English dataflow description with replacement link and explanatory note (#121)', () => {
    const dataflow = dataflowWith({
      code: 'prc_hicp_manr',
      descriptionsXml: HICP_MANR_DESCRIPTION_XML,
      annotationsXml: HICP_MANR_NOTES_XML,
    });
    const { meta } = parseSdmxDatasetMetadata(dataflow, SDMX_CONSTRAINT_XML, 'prc_hicp_manr');
    expect(meta.description).toBe(
      'The Harmonised Index of Consumer Prices (HICP) measures price changes of various consumer goods and services over time (inflation). The annual rate of change is the percentage change in one month compared to the same month of the previous year, also called annual inflation. It is calculated from the monthly indices and rounded to one decimal place. Please note that this dataset is no longer updated and replaced by dataset prc_hicp_minr (https://ec.europa.eu/eurostat/databrowser/bookmark/60ebcdf2-9eb8-4901-b98e-46b62b318ea4?lang=en&createdAt=2026-05-20T13:19:44Z)',
    );
    expect(meta.notes).toEqual([
      {
        label: 'Information note',
        url: 'https://ec.europa.eu/eurostat/databrowser-backend/api/public/explanatory-notes/get/Info_note_HICP_COICOP18_20260128.pdf',
      },
    ]);
  });

  it('normalizes prc_hicp_minr HTML lists, &nbsp;, and literal U+202F (#121)', () => {
    const dataflow = dataflowWith({
      code: 'prc_hicp_minr',
      descriptionsXml: HICP_MINR_DESCRIPTION_XML,
    });
    const { meta } = parseSdmxDatasetMetadata(dataflow, SDMX_CONSTRAINT_XML, 'prc_hicp_minr');
    expect(meta.description).toBe(
      [
        'The Harmonised Index of Consumer Prices (HICP) measures price changes of various consumer goods and services over time (inflation). This dataset is compiled according to the European Classification of Individual Consumption According to Purpose (ECOICOP) ver. 2, available in base years 2025=100 and 2015=100. This dataset includes four monthly indicators:',
        '- the index, measuring price changes in relation to a base year',
        '- the annual rate of change, representing the percentage change in a reference month compared to the same month of the previous year (also called annual inflation)',
        '- the monthly rate of change, representing the percentage change in consumer price indices in a reference month compared to the previous month (also called monthly inflation)',
        '- the 12-month average rate of change, comparing the average index over a 12-month period to the average index previous 12-month period.',
        '',
        'All the rates are calculated from the monthly HICP indices.',
      ].join('\n'),
    );
    expect(meta).not.toHaveProperty('notes');
  });

  it('ignores descendant codelist descriptions and non-English-only dataflow descriptions (#121)', () => {
    const dataflow = dataflowWith({
      code: 'nama_10_gdp',
      descriptionsXml: '<c:Description xml:lang="fr">Uniquement en français.</c:Description>',
      codelistDescriptionXml:
        '<c:Description xml:lang="en">Frequency codelist description</c:Description>',
    });
    const { meta } = parseSdmxDatasetMetadata(dataflow, SDMX_CONSTRAINT_XML, 'nama_10_gdp');
    expect(meta).not.toHaveProperty('description');
    expect(meta).not.toHaveProperty('notes');
  });

  it('handles multi-note dataflows, Comext notes without AnnotationTitle, and duplicate URLs (#121)', () => {
    const marDataflow = dataflowWith({
      code: 'mar_v_est',
      annotationsXml: MAR_V_EST_NOTES_XML + MAR_V_EST_NOTES_XML,
    });
    const mar = parseSdmxDatasetMetadata(marDataflow, SDMX_CONSTRAINT_XML, 'mar_v_est').meta;
    expect(mar.notes).toEqual([
      {
        label: 'Statistics under development',
        url: 'https://ec.europa.eu/eurostat/web/statistics-under-development/overview',
      },
      {
        label: 'Information note',
        url: 'https://ec.europa.eu/eurostat/databrowser-backend/api/public/explanatory-notes/get/Info_note_MAR_20241113.pdf',
      },
    ]);

    const comextDataflow = dataflowWith({
      code: 'DS-059358',
      annotationsXml: COMEXT_IMPORTANT_NOTICE_XML,
    });
    const comext = parseSdmxDatasetMetadata(comextDataflow, SDMX_CONSTRAINT_XML, 'DS-059358').meta;
    expect(comext.notes).toEqual([
      {
        label: 'Important notice',
        url: 'https://ec.europa.eu/eurostat/databrowser-backend/api/public/explanatory-notes/get/Info_note_PRODCOM_2025.pdf',
      },
    ]);
  });

  it('puts footnotes last and prefers the English explanatory label for shared URLs', () => {
    const shared = UNE_FOOTNOTE_XML.replaceAll(
      'https://ec.europa.eu/eurostat/cache/metadata/Annexes/une_rt_m_esms_an_footnote.xlsx',
      'https://example.test/note',
    );
    const annotationsXml = `${UNE_FOOTNOTE_XML}${shared}<c:Annotation><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationText xml:lang="en">Explanation</c:AnnotationText><c:AnnotationURL>https://example.test/note</c:AnnotationURL></c:Annotation>${UNE_FOOTNOTE_XML}`;
    const xml = dataflowWith({ annotationsXml });
    expect(
      parseSdmxDatasetMetadata(xml, SDMX_CONSTRAINT_XML, 'earn_ses_annual').meta.notes,
    ).toEqual([
      { label: 'Explanation', url: 'https://example.test/note' },
      {
        label: 'Footnote (metadata)',
        url: 'https://ec.europa.eu/eurostat/cache/metadata/Annexes/une_rt_m_esms_an_footnote.xlsx',
      },
    ]);
  });

  it('omits unusable footnotes and those attached to a codelist', () => {
    const blank = UNE_FOOTNOTE_XML.replaceAll('Footnote (metadata)', ' &amp;nbsp; ');
    const unsafe = UNE_FOOTNOTE_XML.replaceAll('https:', 'file:');
    const xml = dataflowWith({
      annotationsXml: `${blank}${unsafe}`,
      codelistDescriptionXml: `<c:Annotations>${UNE_FOOTNOTE_XML}</c:Annotations>`,
    });
    expect(
      parseSdmxDatasetMetadata(xml, SDMX_CONSTRAINT_XML, 'earn_ses_annual').meta,
    ).not.toHaveProperty('notes');
  });

  it('handles non-English-only notes, missing/non-http URLs, blank labels, and multi-lang annotations (#121)', () => {
    const annotationsXml =
      // Non-English only — dropped
      '<c:Annotation><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>https://example.test/fr-only.pdf</c:AnnotationURL><c:AnnotationText xml:lang="fr">Note française</c:AnnotationText></c:Annotation>' +
      // Missing URL — dropped
      '<c:Annotation><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>   </c:AnnotationURL><c:AnnotationText xml:lang="en">Missing URL</c:AnnotationText></c:Annotation>' +
      // Non-http(s) scheme — dropped
      '<c:Annotation><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>javascript:alert(1)</c:AnnotationURL><c:AnnotationText xml:lang="en">Bad scheme</c:AnnotationText></c:Annotation>' +
      // Blank label — dropped
      '<c:Annotation><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>https://example.test/blank.pdf</c:AnnotationURL><c:AnnotationText xml:lang="en">&amp;nbsp; \u202F </c:AnnotationText></c:Annotation>' +
      // Multiple language AnnotationText nodes in one Annotation — picks English
      '<c:Annotation><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>https://example.test/multi.pdf</c:AnnotationURL><c:AnnotationText xml:lang="de">Hinweis</c:AnnotationText><c:AnnotationText xml:lang="en">Valid&amp;nbsp;note</c:AnnotationText></c:Annotation>';
    const dataflow = dataflowWith({ code: 'test_notes', annotationsXml });
    const { meta } = parseSdmxDatasetMetadata(dataflow, SDMX_CONSTRAINT_XML, 'test_notes');
    expect(meta.notes).toEqual([{ label: 'Valid note', url: 'https://example.test/multi.pdf' }]);
  });

  it('omits blank HTML-only descriptions like <p> </p> and Quill cursor sentinels (#121)', () => {
    for (const raw of [
      '&lt;p> &lt;/p>',
      '&lt;p>&amp;nbsp;&lt;/p>&lt;span class="ql-cursor">\uFEFF&lt;/span>',
    ]) {
      const dataflow = dataflowWith({
        code: 'cens_21urb01',
        descriptionsXml: `<c:Description xml:lang="en">${raw}</c:Description>`,
      });
      const { meta } = parseSdmxDatasetMetadata(dataflow, SDMX_CONSTRAINT_XML, 'cens_21urb01');
      expect(meta).not.toHaveProperty('description');
    }
  });

  it('keeps geo and flat dimensions free of verbatim level fields on values and sampleValues (characterization)', () => {
    const parsed = parseSdmxDatasetMetadata(
      SDMX_DATAFLOW_XML,
      SDMX_CONSTRAINT_XML,
      'earn_ses_annual',
    );
    expect(parsed.valuesByDimension.geo?.every((v) => !('level' in v))).toBe(true);
    expect(parsed.valuesByDimension.unit?.every((v) => !('level' in v))).toBe(true);
    const geoDim = parsed.meta.dimensions.find(({ code }) => code === 'geo');
    const unitDim = parsed.meta.dimensions.find(({ code }) => code === 'unit');
    expect(geoDim?.sampleValues?.every((v) => !('level' in v))).toBe(true);
    expect(unitDim?.sampleValues?.every((v) => !('level' in v))).toBe(true);
    expect(parsed.geoLevelsByCode.DE).toBe('country');
  });

  it('attaches trimmed verbatim LEVEL on non-geo values and sampleValues while leaving geo and flat dimensions unchanged (#122)', () => {
    const parsed = parseSdmxDatasetMetadata(
      LEVELED_DATAFLOW_XML,
      LEVELED_CONSTRAINT_XML,
      'prc_hicp_minr',
    );

    expect(parsed.valuesByDimension.coicop18?.slice(0, 3)).toEqual([
      { code: 'TOTAL', label: 'All-items HICP', level: 'AGG' },
      { code: 'NRG', label: 'Energy', level: 'AGG' },
      { code: 'CP01', label: 'Food and non-alcoholic beverages', level: '1' },
    ]);
    // Whitespace around LEVEL is trimmed.
    expect(parsed.valuesByDimension.coicop18?.find(({ code }) => code === 'CP045')).toEqual({
      code: 'CP045',
      label: 'Electricity, gas and other fuels',
      level: '2',
    });

    // Mixed annotated/unannotated non-geo dimension omits level on unannotated codes.
    const citizen = parsed.valuesByDimension.citizen;
    expect(citizen?.find(({ code }) => code === 'STLS')).toEqual({
      code: 'STLS',
      label: 'Stateless',
      level: 'OTH',
    });
    const unannotated = citizen?.find(({ code }) => code === 'UNANN');
    expect(unannotated).toEqual({ code: 'UNANN', label: 'Unannotated citizen code' });
    expect(unannotated).not.toHaveProperty('level');

    // sampleValues carries level for non-geo leveled dimensions, never for geo or flat unit.
    const coicopDim = parsed.meta.dimensions.find(({ code }) => code === 'coicop18');
    expect(coicopDim?.sampleValues?.slice(0, 3)).toEqual([
      { code: 'TOTAL', label: 'All-items HICP', level: 'AGG' },
      { code: 'NRG', label: 'Energy', level: 'AGG' },
      { code: 'CP01', label: 'Food and non-alcoholic beverages', level: '1' },
    ]);

    const geoDim = parsed.meta.dimensions.find(({ code }) => code === 'geo');
    expect(parsed.valuesByDimension.geo?.every((v) => !('level' in v))).toBe(true);
    expect(geoDim?.sampleValues?.every((v) => !('level' in v))).toBe(true);
    expect(parsed.geoLevelsByCode).toMatchObject({
      EU27_2020: 'aggregate',
      DE: 'country',
      DE1: 'nuts1',
      DE11: 'nuts2',
      DE111: 'nuts3',
    });

    const unitDim = parsed.meta.dimensions.find(({ code }) => code === 'unit');
    expect(parsed.valuesByDimension.unit?.every((v) => !('level' in v))).toBe(true);
    expect(unitDim?.sampleValues?.every((v) => !('level' in v))).toBe(true);
  });
});

describe('normalizeDescriptionHtml (#121)', () => {
  it('converts Eurostat HTML forms: paragraphs, empty <p></p> spacers, tables, ordered lists, and spans', () => {
    expect(
      normalizeDescriptionHtml('<p>Para one.</p><p></p><p>Para two.</p><p></p><p>Para three.</p>'),
    ).toBe('Para one.\n\nPara two.\n\nPara three.');

    expect(
      normalizeDescriptionHtml(
        '<table style="border: 1px solid #000;"><tbody><tr><td data-row="1">Single cell table text.</td></tr></tbody></table>',
      ),
    ).toBe('Single cell table text.');

    expect(
      normalizeDescriptionHtml(
        '<span>Intro:</span><ol><li><span> item one,</span></li><li><span>item two.</span></li></ol><span>Outro.<span class="ql-cursor">\uFEFF</span></span>',
      ),
    ).toBe('Intro:\n- item one,\n- item two.\n\nOutro.');
  });

  it('handles quoted, unquoted, spaced-equals hrefs, malformed </a., and anchor edge cases', () => {
    // TAI11: unquoted href, space after =, malformed </a. preserving trailing period, and raw `> 10`
    expect(
      normalizeDescriptionHtml(
        'Based on <a href=https://land.copernicus.eu/guide>Corine</a>. Erosion > 10 t/ha/yr. Provider – <a href= https://ec.europa.eu/jrc/en>JRC – ISPRA</a. Next sentence.',
      ),
    ).toBe(
      'Based on Corine (https://land.copernicus.eu/guide). Erosion > 10 t/ha/yr. Provider – JRC – ISPRA (https://ec.europa.eu/jrc/en). Next sentence.',
    );

    // Leading space inside <a> (PRC_HICP_CANN)
    expect(
      normalizeDescriptionHtml('replaced by <a href="https://example.test/ct"> prc_hicp_ct</a>'),
    ).toBe('replaced by prc_hicp_ct (https://example.test/ct)');

    // text === url does not duplicate URL; empty text emits bare URL; nested inline tags strip cleanly
    expect(
      normalizeDescriptionHtml(
        '<a href="https://example.test/same">https://example.test/same</a> and <a href="https://example.test/empty">&nbsp;</a> and <a href="https://example.test/b"><strong>Bold</strong> link</a>',
      ),
    ).toBe(
      'https://example.test/same and https://example.test/empty and Bold link (https://example.test/b)',
    );

    // Default-deny non-http(s) schemes and non-href attributes; unclosed anchor keeps text
    expect(
      normalizeDescriptionHtml(
        '<a href="javascript:alert(1)">js</a> <a href="data:text/html,hi">data</a> <a href="mailto:a@b.test">mail</a> <a href="/rel">rel</a> <a href="ftp://example.test/f">ftp</a> <a data-href="https://evil.test">attr</a> <a href="https://example.test/unclosed">tail',
      ),
    ).toBe('js data mail rel ftp attr tail');
  });

  it('converts HTML tags before decoding double-encoded entities and preserves non-tag comparisons', () => {
    // EF_FSI_NFM (`new &gt;40`), CEI_SRM030 (`&ndash;`), plus `&mdash;`, `&quot;`, `&amp;`, `&lt;script&gt;`, numeric refs, and plain `< 5%`
    expect(
      normalizeDescriptionHtml(
        'Farm manager (new ≤40, new &gt;40, &lt;5, &lt;script&gt;) &ndash; &mdash; &quot;quoted&quot; &amp; Caf&#233; &#xE9; &#x110000; &#xD800; &#xDFFF; &#0; &#x00; < 5% and <= 10 and > 40.\u00A0\u202F',
      ),
    ).toBe(
      'Farm manager (new ≤40, new >40, <5, <script>) – — "quoted" & Café é &#x110000; &#xD800; &#xDFFF; &#0; &#x00; < 5% and <= 10 and > 40.',
    );
  });

  it('strips HTML comments without parsing nested tags and keeps unclosed comment openers literal', () => {
    expect(normalizeDescriptionHtml('Visible<!-- secret comment --> text')).toBe('Visible text');
    expect(
      normalizeDescriptionHtml('Before <!-- <a href="https://evil.example">hidden</a> --> After'),
    ).toBe('Before After');
    expect(normalizeDescriptionHtml('Open <!-- trailing text')).toBe('Open <!-- trailing text');
  });

  it('scales linearly in thread CPU across 64× adversarial inputs (no backtracking)', () => {
    const shapes: Array<{ build: (n: number) => string; name: string }> = [
      { name: 'repeated opener without closer', build: (n) => '<a href="https://e.eu"'.repeat(n) },
      { name: 'unclosed quote opener', build: (n) => '<a href="https://e.eu'.repeat(n) },
      { name: 'nested openers', build: (n) => '<a'.repeat(n) + '>'.repeat(n) },
      { name: 'unclosed tags', build: (n) => '<span class="x" '.repeat(n) },
      { name: 'unclosed comments', build: (n) => '<!-- '.repeat(n) },
      { name: 'nbsp and spaces', build: (n) => '&nbsp; '.repeat(n) },
      { name: 'long line ending in break', build: (n) => `${'§1 x'.repeat(n)}\ny` },
      { name: 'breaks throughout', build: (n) => '  \r\n'.repeat(n) },
    ];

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

    const baseSize = 5_000;
    const sizes = [10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
    const reps = 3;
    const maxCpuUs = 500_000;

    for (const { name, build } of shapes) {
      const baseInput = build(baseSize);
      // Warm up JIT before timing.
      normalizeDescriptionHtml(baseInput);

      for (const size of sizes) {
        const largeInput = build(size);
        const scale = size / baseSize;
        // Re-time baseline immediately beside each larger size to defeat P/E-core jitter and GC pauses.
        const baseUs = Math.max(
          measureBestUs(() => {
            for (let r = 0; r < reps; r++) normalizeDescriptionHtml(baseInput);
          }),
          1,
        );
        const largeUs = measureBestUs(() => {
          for (let r = 0; r < reps; r++) normalizeDescriptionHtml(largeInput);
        });
        const ratio = largeUs / baseUs;
        // Quadratic at 64× would be ~4,096×; allow generous headroom for allocator noise while catching superlinear growth.
        const maxRatio = Math.max(16, scale * 4);
        expect(ratio, `${name} at ${size} (${scale}×): ${largeUs}us / ${baseUs}us`).toBeLessThan(
          maxRatio,
        );
        expect(largeUs / reps, `${name} at ${size} absolute CPU ceiling`).toBeLessThan(maxCpuUs);
      }
    }
  }, 0);
});

describe('extractReplacementDataset and parseSdmxDataflowStatus (#126)', () => {
  const readFixture = (name: string) =>
    readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

  it.each([
    [
      'PRC_HICP_AIND',
      'The Harmonised Index of Consumer Prices (HICP) measures price changes.\n\nPlease note that this dataset is no longer updated and replaced by prc_hicp_ainr (https://ec.europa.eu/eurostat/databrowser/bookmark/f7a8b7e0-9b0e-4652-a82b-ad4ffc058b1b?lang=en&createdAt=2026-05-20T13:25:22Z)',
      'prc_hicp_ainr',
    ],
    [
      'PRC_HICP_AIND$DV_2561',
      'Average index.\n\nPlease note that this dataset is no longer updated and replaced by prc_hicp_ainr (https://ec.europa.eu/eurostat/databrowser/bookmark/f7a8b7e0-9b0e-4652-a82b-ad4ffc058b1b?lang=en&createdAt=2026-05-20T13:25:22Z)',
      'prc_hicp_ainr',
    ],
    [
      'PRC_HICP_AIND$DV_2581',
      'Annual average.\n\nPlease note that this dataset is no longer updated and replaced by prc_hicp_ainr (https://ec.europa.eu/eurostat/databrowser/bookmark/f7a8b7e0-9b0e-4652-a82b-ad4ffc058b1b?lang=en&createdAt=2026-05-20T13:25:22Z)',
      'prc_hicp_ainr',
    ],
    [
      'PRC_HICP_APC',
      'Status is set to ‘1’, and ‘0’ otherwise. Please note that this dataset is no longer updated and replaced by prc_hicp_admp (https://ec.europa.eu/eurostat/databrowser/bookmark/241e15ae-262d-484d-93d6-d999b05cce14?lang=en&createdAt=2026-05-20T13:30:59Z).',
      'prc_hicp_admp',
    ],
    [
      'PRC_HICP_CANN',
      'It is calculated from the monthly HICP-CT indices. Please note that this dataset is no longer updated and replaced by prc_hicp_ct (https://ec.europa.eu/eurostat/databrowser/bookmark/97831928-da29-4c2b-9887-6566aaa8c2cb?lang=en&createdAt=2026-05-20T13:29:57Z)',
      'prc_hicp_ct',
    ],
    [
      'PRC_HICP_CIND',
      'Data are available with 2 decimals for the aggregates and 1 or 2 decimals for countries.Please note that this dataset is no longer updated and replaced by prc_hicp_ct (https://ec.europa.eu/eurostat/databrowser/bookmark/97831928-da29-4c2b-9887-6566aaa8c2cb?lang=en&createdAt=2026-05-20T13:29:57Z)',
      'prc_hicp_ct',
    ],
    [
      'PRC_HICP_CMON',
      'It is calculated from the monthly HICP-CT indices.Please note that this dataset is no longer updated and replaced by prc_hicp_ct (https://ec.europa.eu/eurostat/databrowser/bookmark/97831928-da29-4c2b-9887-6566aaa8c2cb?lang=en&createdAt=2026-05-20T13:29:57Z)',
      'prc_hicp_ct',
    ],
    [
      'PRC_HICP_COW',
      'For each country aggregate and year, the country weights add up to 1,000. Please note that this dataset is no longer updated and replaced by prc_hicp_cw (https://ec.europa.eu/eurostat/databrowser/bookmark/0f8ce8b4-6b67-4b84-b512-3200e5b7b82b?lang=en&createdAt=2026-05-20T13:32:00Z)',
      'prc_hicp_cw',
    ],
    [
      'PRC_HICP_CTRB',
      'Their impact on the inflation rate is measured in percentage points. Please note that this dataset is no longer updated and replaced by prc_hicp_ctr (https://ec.europa.eu/eurostat/databrowser/bookmark/143d8cfc-04e9-44c3-a719-cd45df2cd172?lang=en&createdAt=2026-05-20T13:27:32Z)',
      'prc_hicp_ctr',
    ],
    [
      'PRC_HICP_FP',
      'Covering both the current and the previous reference years. Please note that this dataset is no longer updated and replaced by prc_hicp_fpd (https://ec.europa.eu/eurostat/databrowser/bookmark/fee13e71-7213-42a4-bb71-c5eb2cd784d5?lang=en&createdAt=2026-05-20T13:29:04Z)As a result of a technical error, the “first published data” dataset [prc_hicp_fp] for December 2025 published on 17 January 2026 was updated on 6 February 2026.',
      'prc_hicp_fpd',
    ],
    [
      'PRC_HICP_INW',
      'Item weights add up to 1,000.Please note that this dataset is no longer updated and replaced by prc_hicp_iw (https://ec.europa.eu/eurostat/databrowser/bookmark/6e55a9de-2fdd-4fbd-b55d-d44753f11ce2?lang=en&createdAt=2026-05-20T13:32:59Z)',
      'prc_hicp_iw',
    ],
    [
      'PRC_HICP_MANR (SDMX)',
      'Rounded to one decimal place. Please note that this dataset is no longer updated and replaced by dataset prc_hicp_minr (https://ec.europa.eu/eurostat/databrowser/bookmark/60ebcdf2-9eb8-4901-b98e-46b62b318ea4?lang=en&createdAt=2026-05-20T13:19:44Z)',
      'prc_hicp_minr',
    ],
    [
      'PRC_HICP_MANR (JSON-stat discontinued)',
      'Rounded to one decimal place.\n\nPlease note that this dataset is discontinued and replaced by dataset prc_hicp_minr (https://ec.europa.eu/eurostat/databrowser/bookmark/60ebcdf2-9eb8-4901-b98e-46b62b318ea4?lang=en&createdAt=2026-05-20T13:19:44Z)',
      'prc_hicp_minr',
    ],
    [
      'PRC_HICP_MIDX',
      '1 or 2 decimals for countries.Please note that this dataset is no longer updated and replaced by dataset prc_hicp_minr (https://ec.europa.eu/eurostat/databrowser/bookmark/60ebcdf2-9eb8-4901-b98e-46b62b318ea4?lang=en&createdAt=2026-05-20T13:19:44Z)',
      'prc_hicp_minr',
    ],
    [
      'PRC_HICP_MIDX$DV_2582',
      '1 or 2 decimals for countries.Please note that this dataset is no longer updated and replaced by dataset prc_hicp_minr (https://ec.europa.eu/eurostat/databrowser/bookmark/60ebcdf2-9eb8-4901-b98e-46b62b318ea4?lang=en&createdAt=2026-05-20T13:19:44Z)',
      'prc_hicp_minr',
    ],
    [
      'PRC_HICP_MIDX$DV_2583',
      '1 or 2 decimals for countries.Please note that this dataset is no longer updated and replaced by dataset prc_hicp_minr (https://ec.europa.eu/eurostat/databrowser/bookmark/60ebcdf2-9eb8-4901-b98e-46b62b318ea4?lang=en&createdAt=2026-05-20T13:19:44Z)',
      'prc_hicp_minr',
    ],
    [
      'PRC_HICP_MMOR',
      'It is calculated from the monthly HICP indices. Please note that this dataset is no longer updated and replaced by dataset prc_hicp_minr (https://ec.europa.eu/eurostat/databrowser/bookmark/60ebcdf2-9eb8-4901-b98e-46b62b318ea4?lang=en&createdAt=2026-05-20T13:19:44Z)',
      'prc_hicp_minr',
    ],
    [
      'PRC_HICP_MV12R',
      'It is calculated from the monthly HICP indices. Please note that this dataset is no longer updated and replaced by dataset prc_hicp_minr (https://ec.europa.eu/eurostat/databrowser/bookmark/60ebcdf2-9eb8-4901-b98e-46b62b318ea4?lang=en&createdAt=2026-05-20T13:19:44Z)',
      'prc_hicp_minr',
    ],
    [
      'Comext DS-code and uppercase phrasing',
      'NOTICE: THIS DATASET IS DISCONTINUED AND REPLACED BY DS-045409.',
      'DS-045409',
    ],
    [
      'Predefined view code with $',
      'This dataset is no longer updated and replaced by PRC_HICP_AIND$DV_2561.',
      'PRC_HICP_AIND$DV_2561',
    ],
    [
      'length-expanding Unicode before replacement clause',
      'İstanbul note. This dataset is discontinued and replaced by prc_hicp_minr.',
      'prc_hicp_minr',
    ],
  ])('extracts replacement for %s', (_label, text, expected) => {
    expect(extractReplacementDataset(text)).toBe(expected);
  });

  it.each([
    ['undefined', undefined],
    ['empty string', ''],
    [
      'PRC_HICP_MINR active description',
      'This dataset is compiled according to ECOICOP ver. 2, available in base years 2025=100 and 2015=100.',
    ],
    [
      'PRC_HICP_FPD corrected release note',
      'As a result of a technical error, the “first released data” dataset [prc_hicp_fpd] for January 2026 published on 25 February 2026 was updated on 3 March 2026.',
    ],
    [
      'LFSO_24LMK06 statistical replacement prose',
      'Assignment or the period of absence of an employee temporarily replaced.',
    ],
    [
      'TESPN260 aggregate replacement ratio',
      'The aggregate replacement ratio is defined as the ratio of median individual gross pensions.',
    ],
    [
      'TEIMF050 bond replacement prose',
      'The bond or the bonds of the basket have to be replaced regularly to avoid any maturity drift.',
    ],
    [
      'EF_FSI_NFM retiring farmers',
      'Keep rural areas economically active and replace retiring farmers.',
    ],
    [
      'cross-sentence separation',
      'This dataset is discontinued. Historical methodology was replaced by prc_hicp_minr.',
    ],
    [
      'cross-paragraph separation',
      'This dataset is no longer updated\n\nLater paragraphs mention replaced by prc_hicp_minr',
    ],
    [
      'bare URL after replaced by',
      'This dataset is discontinued and replaced by https://ec.europa.eu/eurostat',
    ],
    [
      'missing left word boundary on trigger',
      'xthis dataset is discontinued and replaced by prc_hicp_minr',
    ],
    [
      'missing right word boundary on trigger',
      'this dataset is discontinuedly and replaced by prc_hicp_minr',
    ],
    [
      'missing code after dataset keyword',
      'This dataset is no longer updated and replaced by dataset.',
    ],
  ])('returns undefined for %s', (_label, text) => {
    expect(extractReplacementDataset(text)).toBeUndefined();
  });

  it.each([
    {
      file: 'status-prc-hicp-manr.xml',
      code: 'prc_hicp_manr',
      expected: {
        lastUpdated: '2026-02-06T23:00:00+0100',
        metadataUrl: 'https://ec.europa.eu/eurostat/cache/metadata/en/prc_hicp_esms.htm',
        replacedBy: 'prc_hicp_minr',
      },
    },
    {
      file: 'status-prc-hicp-fp.xml',
      code: 'PRC_HICP_FP',
      expected: {
        lastUpdated: '2026-02-06T23:00:00+0100',
        metadataUrl: 'https://ec.europa.eu/eurostat/cache/metadata/en/prc_hicp_esms.htm',
        replacedBy: 'prc_hicp_fpd',
      },
    },
    {
      file: 'status-prc-hicp-inw.xml',
      code: 'prc_hicp_inw',
      expected: {
        lastUpdated: '2025-08-20T11:00:00+0200',
        metadataUrl: 'https://ec.europa.eu/eurostat/cache/metadata/en/prc_hicp_esms.htm',
        replacedBy: 'prc_hicp_iw',
      },
    },
    {
      file: 'status-prc-hicp-minr.xml',
      code: 'prc_hicp_minr',
      expected: {
        lastUpdated: '2026-12-17T11:00:00+0100',
        metadataUrl: 'https://ec.europa.eu/eurostat/cache/metadata/en/prc_hicp_esms.htm',
      },
    },
    {
      file: 'status-prc-hicp-fpd.xml',
      code: 'prc_hicp_fpd',
      expected: {
        lastUpdated: '2026-12-17T11:00:00+0100',
        metadataUrl: 'https://ec.europa.eu/eurostat/cache/metadata/en/prc_hicp_esms.htm',
      },
    },
    {
      file: 'status-ds-045409.xml',
      code: 'ds-045409',
      expected: {
        lastUpdated: '2026-12-16T11:00:00+0100',
        metadataUrl: 'https://ec.europa.eu/eurostat/cache/metadata/en/ext_go_detail_sims.htm',
      },
    },
    {
      file: 'methodology/df-lfst-r-lfu3rt-none.xml',
      code: 'lfst_r_lfu3rt',
      expected: {
        lastUpdated: '2026-12-10T23:00:00+0100',
        metadataUrl: 'https://ec.europa.eu/eurostat/cache/metadata/en/reg_lmk_esms.htm',
      },
    },
    {
      file: 'methodology/df-nrg-d-cv-none.xml',
      code: 'nrg_d_cv',
      expected: {
        lastUpdated: '2026-11-18T23:00:00+0100',
      },
    },
  ])('parseSdmxDataflowStatus parses $file for $code', ({ file, code, expected }) => {
    expect(parseSdmxDataflowStatus(readFixture(file), code)).toEqual(expected);
  });

  it('parseSdmxDataflowStatus ignores non-English descriptions, omits absent fields, and rejects bad XML', () => {
    const frOnly = dataflowWith({
      code: 'only_fr',
      descriptionsXml:
        '<c:Description xml:lang="fr">this dataset is discontinued and replaced by fake_code</c:Description>',
    })
      .replace(
        /<c:Annotation><c:AnnotationTitle>2026-02-09T23:00:00\+0100<\/c:AnnotationTitle><c:AnnotationType>UPDATE_DATA<\/c:AnnotationType><\/c:Annotation>/,
        '',
      )
      .replace(
        /<c:Annotation><c:AnnotationType>ESMS_HTML<\/c:AnnotationType>.*?<\/c:Annotation>/,
        '',
      );
    expect(parseSdmxDataflowStatus(frOnly, 'only_fr')).toEqual({});

    expect(() =>
      parseSdmxDataflowStatus(readFixture('status-prc-hicp-manr.xml'), 'other_code'),
    ).toThrow(/omitted dataset/);
    expect(() => parseSdmxDataflowStatus('<unclosed>', 'prc_hicp_manr')).toThrow();
    expect(() => parseSdmxDataflowStatus('<!DOCTYPE x><m:Structure/>', 'prc_hicp_manr')).toThrow();
  });

  it.each([
    {
      name: 'repeated notice phrase',
      sizes: [10_000, 20_000, 40_000, 80_000, 160_000, 320_000],
      build: (n: number) => 'this dataset is discontinued '.repeat(Math.max(1, Math.floor(n / 29))),
    },
    {
      name: 'repeated notice with punctuation',
      sizes: [10_000, 20_000, 40_000, 80_000, 160_000, 320_000],
      build: (n: number) =>
        'this dataset is discontinued replaced by ! '.repeat(Math.max(1, Math.floor(n / 43))),
    },
    {
      name: 'separated sentences',
      sizes: [10_000, 20_000, 40_000, 80_000, 160_000, 320_000],
      build: (n: number) =>
        `${'this dataset is discontinued. '.repeat(Math.max(1, Math.floor(n / 30)))}replaced by prc_hicp_minr`,
    },
    {
      name: 'paragraph-separated sentences',
      sizes: [10_000, 20_000, 40_000, 80_000, 160_000, 320_000],
      build: (n: number) =>
        `${'this dataset is no longer updated\n\n'.repeat(Math.max(1, Math.floor(n / 35)))}replaced by prc_hicp_minr`,
    },
    {
      name: 'overlapping phrase prefix',
      sizes: [10_000, 20_000, 40_000, 80_000, 160_000, 320_000],
      build: (n: number) =>
        `${'this dataset is '.repeat(Math.max(1, Math.floor(n / 16)))}discontinued replaced by !`,
    },
    {
      name: 'long single sentence',
      sizes: [10_000, 20_000, 40_000, 80_000, 160_000, 320_000],
      build: (n: number) => `this dataset is no longer updated ${'a'.repeat(n)}`,
    },
    {
      name: 'trailing newline',
      sizes: [10_000, 20_000, 40_000, 80_000],
      build: (n: number) => `${'§1 x'.repeat(n)}\ny`,
    },
    {
      name: 'crlf whitespace',
      sizes: [10_000, 20_000, 40_000, 80_000],
      build: (n: number) => '  \r\n'.repeat(n),
    },
  ])(
    'stays linear over $name',
    ({ name, sizes, build }) => {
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

      const baseSize = 5_000;
      const baseInput = build(baseSize);
      const reps = 5;
      // Warm up JIT past optimizing-compiler tiers before timing.
      for (let w = 0; w < 25; w++) extractReplacementDataset(baseInput);
      const warmupInput = build(sizes.at(-1) ?? 80_000);
      for (let w = 0; w < 20; w++) extractReplacementDataset(warmupInput);

      let leastMaxSpanRatio = Number.POSITIVE_INFINITY;
      const maxSize = sizes.at(-1) ?? 80_000;

      for (const size of sizes) {
        const largeInput = build(size);
        // Re-time baseline immediately beside each larger size to defeat P/E-core jitter.
        let bestPairRatio = Number.POSITIVE_INFINITY;
        let bestLargePerCallUs = Number.POSITIVE_INFINITY;
        for (let pair = 0; pair < 3; pair++) {
          const baseUs = Math.max(
            measureBestUs(() => {
              for (let r = 0; r < reps; r++) extractReplacementDataset(baseInput);
            }),
            1,
          );
          const largeUs = measureBestUs(() => {
            for (let r = 0; r < reps; r++) extractReplacementDataset(largeInput);
          });
          bestPairRatio = Math.min(bestPairRatio, largeUs / baseUs);
          bestLargePerCallUs = Math.min(bestLargePerCallUs, largeUs / reps);
        }
        expect(bestLargePerCallUs, `${name} at ${size} per-call CPU ceiling (us)`).toBeLessThan(
          50_000,
        );
        if (size === maxSize) leastMaxSpanRatio = bestPairRatio;
      }

      expect(leastMaxSpanRatio, `${name} ratio across ${baseSize}→${maxSize}`).toBeLessThan(256);
    },
    0,
  );
});
