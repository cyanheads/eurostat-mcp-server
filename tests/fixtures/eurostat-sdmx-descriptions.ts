/**
 * @fileoverview Recorded Eurostat SDMX dataflow description and explanatory-note excerpts for #121 tests.
 * @module tests/fixtures/eurostat-sdmx-descriptions
 */

import { SDMX_DATAFLOW_XML } from './eurostat-sdmx-metadata.js';

/** Direct UNE_RT_M footnote annotation, with no localized text. */
export const UNE_FOOTNOTE_XML =
  '<c:Annotation><c:AnnotationTitle>Footnote (metadata)</c:AnnotationTitle><c:AnnotationType>FOOTNOTE</c:AnnotationType><c:AnnotationURL>https://ec.europa.eu/eurostat/cache/metadata/Annexes/une_rt_m_esms_an_footnote.xlsx</c:AnnotationURL></c:Annotation>';

/** Recorded `PRC_HICP_MANR` English description (with replacement link) and explanatory notes. */
export const HICP_MANR_DESCRIPTION_XML =
  '<c:Description xml:lang="de">Der Harmonisierte Verbraucherpreisindex (HVPI) misst Preisänderungen.</c:Description>' +
  '<c:Description xml:lang="fr">L\'indice des prix à la consommation harmonisé (IPCH) mesure l\'inflation.</c:Description>' +
  '<c:Description xml:lang="en">The Harmonised Index of Consumer Prices (HICP) measures price changes of various consumer goods and services over time (inflation). The annual rate of change is the percentage change in one month compared to the same month of the previous year, also called annual inflation. It is calculated from the monthly indices and rounded to one decimal place. Please note that this dataset is no longer updated and replaced by dataset &lt;a href="https://ec.europa.eu/eurostat/databrowser/bookmark/60ebcdf2-9eb8-4901-b98e-46b62b318ea4?lang=en&amp;createdAt=2026-05-20T13:19:44Z" rel="noopener noreferrer" target="_blank" style="color: rgb(36, 36, 36);">prc_hicp_minr&lt;/a></c:Description>';

export const HICP_MANR_NOTES_XML =
  '<c:Annotation><c:AnnotationTitle>text-category</c:AnnotationTitle><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>https://ec.europa.eu/eurostat/databrowser-backend/api/public/explanatory-notes/get/Info_note_HICP_COICOP18_20260128.pdf</c:AnnotationURL><c:AnnotationText xml:lang="de">Informationshinweis</c:AnnotationText></c:Annotation>' +
  '<c:Annotation><c:AnnotationTitle>text-category</c:AnnotationTitle><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>https://ec.europa.eu/eurostat/databrowser-backend/api/public/explanatory-notes/get/Info_note_HICP_COICOP18_20260128.pdf</c:AnnotationURL><c:AnnotationText xml:lang="en">Information note</c:AnnotationText></c:Annotation>' +
  '<c:Annotation><c:AnnotationTitle>text-category</c:AnnotationTitle><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>https://ec.europa.eu/eurostat/databrowser-backend/api/public/explanatory-notes/get/Info_note_HICP_COICOP18_20260128.pdf</c:AnnotationURL><c:AnnotationText xml:lang="fr">Note d\'information</c:AnnotationText></c:Annotation>';

/** Recorded `PRC_HICP_MINR` English description (literal U+202F, `&nbsp;`, `<ul><li>`, `<br>`). */
export const HICP_MINR_DESCRIPTION_XML =
  '<c:Description xml:lang="en">The Harmonised Index of Consumer Prices (HICP)\u202Fmeasures price changes\u202Fof\u202Fvarious consumer goods and services\u202Fover time\u202F(inflation). This dataset is compiled according to the European Classification&amp;nbsp;of Individual Consumption&amp;nbsp;According to Purpose (ECOICOP)&amp;nbsp;ver. 2, available in base years 2025=100 and 2015=100.&amp;nbsp;&amp;nbsp;This dataset includes&amp;nbsp;four monthly&amp;nbsp;indicators:&amp;nbsp;&lt;ul>&lt;li>the index,\u202Fmeasuring\u202Fprice changes\u202Fin relation to\u202Fa\u202Fbase year&amp;nbsp;&lt;/li>&lt;li>the annual rate of change,&amp;nbsp;representing the percentage change in a reference month compared to the same month of the previous year (also called annual inflation)&amp;nbsp;&lt;/li>&lt;li>the monthly rate of change,&amp;nbsp;representing the percentage change in consumer price indices in a reference month compared to the previous month (also called monthly inflation)&lt;/li>&lt;li>the\u202F12-month average rate of change,&amp;nbsp;comparing\u202Fthe average index over a 12-month period to the average index previous 12-month period.&lt;/li>&lt;/ul>&lt;br>All the rates are calculated from the monthly HICP indices.&amp;nbsp;</c:Description>';

/** Recorded `MAR_V_EST` multi-note annotations (2 distinct English notes + de/fr). */
export const MAR_V_EST_NOTES_XML =
  '<c:Annotation><c:AnnotationTitle>info</c:AnnotationTitle><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>https://ec.europa.eu/eurostat/web/statistics-under-development/overview</c:AnnotationURL><c:AnnotationText xml:lang="de">Statistiken in Entwicklung</c:AnnotationText></c:Annotation>' +
  '<c:Annotation><c:AnnotationTitle>info</c:AnnotationTitle><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>https://ec.europa.eu/eurostat/web/statistics-under-development/overview</c:AnnotationURL><c:AnnotationText xml:lang="en">Statistics under development</c:AnnotationText></c:Annotation>' +
  '<c:Annotation><c:AnnotationTitle>info</c:AnnotationTitle><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>https://ec.europa.eu/eurostat/web/statistics-under-development/overview</c:AnnotationURL><c:AnnotationText xml:lang="fr">Statistiques en cours d’élaboration</c:AnnotationText></c:Annotation>' +
  '<c:Annotation><c:AnnotationTitle>text-category</c:AnnotationTitle><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>https://ec.europa.eu/eurostat/databrowser-backend/api/public/explanatory-notes/get/Info_note_MAR_20241113.pdf</c:AnnotationURL><c:AnnotationText xml:lang="de">Informationshinweis</c:AnnotationText></c:Annotation>' +
  '<c:Annotation><c:AnnotationTitle>text-category</c:AnnotationTitle><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>https://ec.europa.eu/eurostat/databrowser-backend/api/public/explanatory-notes/get/Info_note_MAR_20241113.pdf</c:AnnotationURL><c:AnnotationText xml:lang="en">Information note</c:AnnotationText></c:Annotation>' +
  '<c:Annotation><c:AnnotationTitle>text-category</c:AnnotationTitle><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>https://ec.europa.eu/eurostat/databrowser-backend/api/public/explanatory-notes/get/Info_note_MAR_20241113.pdf</c:AnnotationURL><c:AnnotationText xml:lang="fr">Note d\'information</c:AnnotationText></c:Annotation>';

/** Recorded Comext `DS-059358` PRODCOM explanatory note (no `AnnotationTitle`). */
export const COMEXT_IMPORTANT_NOTICE_XML =
  '<c:Annotation><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>https://ec.europa.eu/eurostat/databrowser-backend/api/public/explanatory-notes/get/Info_note_PRODCOM_2025.pdf</c:AnnotationURL><c:AnnotationText xml:lang="de">Wichtiger Hinweis</c:AnnotationText></c:Annotation>' +
  '<c:Annotation><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>https://ec.europa.eu/eurostat/databrowser-backend/api/public/explanatory-notes/get/Info_note_PRODCOM_2025.pdf</c:AnnotationURL><c:AnnotationText xml:lang="en">Important notice</c:AnnotationText></c:Annotation>' +
  '<c:Annotation><c:AnnotationType>DISSEMINATION_EXPLANATORY_LINK</c:AnnotationType><c:AnnotationURL>https://ec.europa.eu/eurostat/databrowser-backend/api/public/explanatory-notes/get/Info_note_PRODCOM_2025.pdf</c:AnnotationURL><c:AnnotationText xml:lang="fr">Avis important</c:AnnotationText></c:Annotation>';

/** Build a dataflow XML from the base fixture with optional code, descriptions, and extra annotations. */
export function dataflowWith(options: {
  annotationsXml?: string;
  code?: string;
  codelistDescriptionXml?: string;
  descriptionsXml?: string;
}): string {
  let xml = SDMX_DATAFLOW_XML;
  if (options.code) xml = xml.replaceAll('EARN_SES_ANNUAL', options.code.toUpperCase());
  if (options.annotationsXml) {
    xml = xml.replace('</c:Annotations>', `${options.annotationsXml}</c:Annotations>`);
  }
  if (options.descriptionsXml) {
    xml = xml.replace('</s:Dataflow>', `${options.descriptionsXml}</s:Dataflow>`);
  }
  if (options.codelistDescriptionXml) {
    xml = xml.replace(
      '<c:Name xml:lang="en">Frequency</c:Name>',
      `<c:Name xml:lang="en">Frequency</c:Name>${options.codelistDescriptionXml}`,
    );
  }
  return xml;
}
