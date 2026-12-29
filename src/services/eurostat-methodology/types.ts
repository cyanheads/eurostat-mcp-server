/**
 * @fileoverview Domain types for the Eurostat ESMS/SIMS methodology service.
 * @module services/eurostat-methodology/types
 */

/** One non-empty section entry in an ESMS/SIMS methodology outline. */
export interface MethodologyOutlineEntry {
  /** Canonical section identifier from the Eurostat concept anchor (e.g., "compar_geo"). */
  id: string;
  /** Rendered character count returned for this ID (own content plus non-empty descendants). */
  length: number;
  /** Dotted Eurostat section number (e.g., "15", "15.1", "6.2.1"). */
  number: string;
  /** Section heading text without the leading section number. */
  title: string;
}

/** One rendered methodology section with Markdown content. */
export interface MethodologySection {
  /** Rendered Markdown body of the section. */
  content: string;
  /** Canonical section identifier (e.g., "compar_geo"). */
  id: string;
  /** Dotted Eurostat section number (e.g., "15.1"). */
  number: string;
  /** Section heading text without the leading section number. */
  title: string;
}

/** A related Eurostat ESMS/SIMS/ESQRS methodology document linked from the page. */
export interface RelatedMethodologyDocument {
  /** Normalized lowercase document slug (e.g., "employ_esms", "employ_simslfs2_es"). */
  document: string;
  /** Display title or national report label. */
  title: string;
}

/** An annex or footnote file linked from the methodology page. */
export interface MethodologyAnnex {
  /** Link label or filename title. */
  title: string;
  /** Resolved absolute http(s) URL. */
  url: string;
}

/** Full parsed representation of a Eurostat ESMS/SIMS/ESMS-IP2/ESQRS HTML page. */
export interface ParsedMethodologyDocument {
  /** Deduplicated annexes from the annex panel, footnote panel, and inline section annex blocks. */
  annexes: readonly MethodologyAnnex[];
  /** Header compiling agency; distinguishes national reports from European files. */
  compilingAgency?: string;
  /** Normalized lowercase document slug (e.g., "employ_esms"). */
  document: string;
  /** Metadata last-update text from `meta_last_update`; omitted when absent. */
  lastUpdated?: string;
  /** Non-empty sections in document order (total subtree rendered length > 0). */
  outline: readonly MethodologyOutlineEntry[];
  /** Deduplicated related documents (excluding self) from related panel, EU button, and country list. */
  relatedDocuments: readonly RelatedMethodologyDocument[];
  /** Lowercased section ID → ordered indices into `sections` returned when that ID is requested. */
  sectionSubtrees: ReadonlyMap<string, readonly number[]>;
  /** Non-empty leaf/body sections in document order. */
  sections: readonly MethodologySection[];
  /** Page title from `<h1>` (fallback `<title>`). */
  title: string;
  /** Methodology page URL. */
  url: string;
}

/** Input to `EurostatMethodologyService.getMethodology`. */
export interface GetMethodologyInput {
  datasetCode?: string;
  document?: string;
  sections?: readonly string[];
}

/** Result returned by `EurostatMethodologyService.getMethodology`. */
export interface MethodologyResult {
  annexes?: MethodologyAnnex[];
  compilingAgency?: string;
  datasetCode?: string;
  document: string;
  lastUpdated?: string;
  outline?: MethodologyOutlineEntry[];
  relatedDocuments?: RelatedMethodologyDocument[];
  sections?: MethodologySection[];
  title: string;
  /** Requested section IDs that did not match any non-empty section (partial match only). */
  unknownSections?: string[];
  url: string;
  /** Valid section IDs from the document outline (included alongside `unknownSections`). */
  validSections?: string[];
}
