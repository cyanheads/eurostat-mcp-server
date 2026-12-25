/**
 * @fileoverview Deterministic SDMX structure fixtures with non-geo classification LEVEL
 * annotations (`coicop18`, `citizen`, mixed annotated/unannotated codes) alongside flat
 * (`unit`) and `geo` dimensions for #122 tests.
 * @module tests/fixtures/dimension-values/classification-levels
 */

import { SDMX_CONSTRAINT_XML, SDMX_DATAFLOW_XML } from '../eurostat-sdmx-metadata.js';

function codeXml(id: string, label: string, level?: string): string {
  const annotations =
    level === undefined
      ? ''
      : `<c:Annotations><c:Annotation><c:AnnotationTitle>${level}</c:AnnotationTitle><c:AnnotationType>LEVEL</c:AnnotationType></c:Annotation></c:Annotations>`;
  return `<s:Code id="${id}">${annotations}<c:Name xml:lang="en">${label}</c:Name></s:Code>`;
}

const COICOP18_CODES: ReadonlyArray<{ code: string; label: string; level?: string }> = [
  { code: 'TOTAL', label: 'All-items HICP', level: 'AGG' },
  { code: 'NRG', label: 'Energy', level: 'AGG' },
  { code: 'CP01', label: 'Food and non-alcoholic beverages', level: '1' },
  { code: 'CP02', label: 'Alcoholic beverages, tobacco and narcotics', level: '1' },
  { code: 'CP03', label: 'Clothing and footwear', level: '1' },
  { code: 'CP04', label: 'Housing, water, electricity, gas and other fuels', level: '1' },
  { code: 'CP011', label: 'Food', level: '2' },
  { code: 'CP012', label: 'Non-alcoholic beverages', level: '2' },
  { code: 'CP0111', label: 'Bread and cereals', level: '3' },
  { code: 'CP01111', label: 'Rice', level: '4' },
  { code: 'CP011111', label: 'White rice', level: '5' },
  // Whitespace around LEVEL to verify trimming on non-geo codelists
  { code: 'CP045', label: 'Electricity, gas and other fuels', level: ' 2 ' },
];

const CITIZEN_CODES: ReadonlyArray<{ code: string; label: string; level?: string }> = [
  { code: 'TOTAL', label: 'Total', level: 'AGG' },
  { code: 'EU27_2020', label: 'European Union - 27 countries', level: 'AGG' },
  { code: 'BE', label: 'Belgium', level: '0' },
  { code: 'DE', label: 'Germany', level: '0' },
  { code: 'FR', label: 'France', level: '0' },
  { code: 'STLS', label: 'Stateless', level: 'OTH' },
  { code: 'UNK', label: 'Unknown', level: 'OTH' },
  // Extra custom token to verify canonical sorting (AGG, numeric asc, OTH, other lex)
  { code: 'EXTRA_Z', label: 'Extra Z', level: 'ZZ' },
  { code: 'EXTRA_10', label: 'Level 10 item', level: '10' },
  { code: 'UNANN', label: 'Unannotated citizen code' },
];

const EXTRA_CODELISTS =
  `<s:Codelist agencyID="ESTAT" id="COICOP18" version="1.0"><c:Name xml:lang="en">ECOICOP ver. 2</c:Name>${COICOP18_CODES.map(({ code, label, level }) => codeXml(code, label, level)).join('')}</s:Codelist>` +
  `<s:Codelist agencyID="ESTAT" id="CITIZEN" version="1.0"><c:Name xml:lang="en">Citizenship</c:Name>${CITIZEN_CODES.map(({ code, label, level }) => codeXml(code, label, level)).join('')}</s:Codelist>`;

const EXTRA_CONCEPTS =
  '<s:Concept id="coicop18"><c:Name xml:lang="en">Classification of individual consumption by purpose (COICOP 2018)</c:Name></s:Concept>' +
  '<s:Concept id="citizen"><c:Name xml:lang="en">Country of citizenship</c:Name></s:Concept>';

const EXTRA_DIMENSIONS =
  '<s:Dimension id="coicop18" position="4"><s:ConceptIdentity><Ref id="coicop18"/></s:ConceptIdentity><s:LocalRepresentation><s:Enumeration><Ref id="COICOP18"/></s:Enumeration></s:LocalRepresentation></s:Dimension>' +
  '<s:Dimension id="citizen" position="5"><s:ConceptIdentity><Ref id="citizen"/></s:ConceptIdentity><s:LocalRepresentation><s:Enumeration><Ref id="CITIZEN"/></s:Enumeration></s:LocalRepresentation></s:Dimension>';

/**
 * SDMX dataflow with `freq`, `unit` (flat), `geo` (NUTS levels), `coicop18` (AGG, 1–5),
 * `citizen` (AGG, 0, 10, OTH, ZZ, plus one unannotated code), and `time`.
 */
export const LEVELED_DATAFLOW_XML = SDMX_DATAFLOW_XML.replaceAll('EARN_SES_ANNUAL', 'PRC_HICP_MINR')
  .replace('</s:Codelists>', `${EXTRA_CODELISTS}</s:Codelists>`)
  .replace('</s:ConceptScheme>', `${EXTRA_CONCEPTS}</s:ConceptScheme>`)
  .replace(
    '<s:TimeDimension id="TIME_PERIOD" position="4">',
    `${EXTRA_DIMENSIONS}<s:TimeDimension id="TIME_PERIOD" position="6">`,
  );

/** Content constraint enumerating every `coicop18` and `citizen` code from {@link LEVELED_DATAFLOW_XML}. */
export const LEVELED_CONSTRAINT_XML = SDMX_CONSTRAINT_XML.replaceAll(
  'EARN_SES_ANNUAL',
  'PRC_HICP_MINR',
).replace(
  '<c:KeyValue id="TIME_PERIOD">',
  `<c:KeyValue id="coicop18">${COICOP18_CODES.map(({ code }) => `<c:Value>${code}</c:Value>`).join('')}</c:KeyValue>` +
    `<c:KeyValue id="citizen">${CITIZEN_CODES.map(({ code }) => `<c:Value>${code}</c:Value>`).join('')}</c:KeyValue>` +
    '<c:KeyValue id="TIME_PERIOD">',
);
