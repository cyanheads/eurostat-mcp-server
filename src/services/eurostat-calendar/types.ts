/**
 * @fileoverview Domain types for Eurostat's release calendar service.
 * @module services/eurostat-calendar/types
 */

/** One normalized entry from Eurostat's release calendar feed. */
export interface CalendarRelease {
  /** Dataset codes named on the entry, cleaned and deduplicated; omitted when none. */
  datasetCodes?: string[];
  /** Release date in `YYYY-MM-DD` (Europe/Luxembourg). */
  date: string;
  /** True when Eurostat flags the entry as a Euro indicator (PEEI) release. */
  euroIndicator: boolean;
  /** Reference period label (e.g., `"December 2026"`); omitted when blank. */
  referencePeriod?: string;
  /** Eurostat statistical theme; omitted when blank. */
  theme?: string;
  /** Release title verbatim as published by Eurostat. */
  title: string;
  /** Release type labels sorted ascending by Eurostat's display order. */
  types: string[];
}

/** Normalized query parameters accepted by `EurostatCalendarService.listReleases()`. */
export interface ListReleasesInput {
  /** Opaque pagination cursor bound to the window, article filter, and folded query. */
  cursor?: string | undefined;
  /** Inclusive start date (`YYYY-MM-DD`); defaults to today in `Europe/Luxembourg`. */
  fromDate?: string | undefined;
  /** Include non-data-release entries (news articles, Statistics Explained, events, publications). */
  includeArticles: boolean;
  /** Page size (1–100); ignored when `cursor` is supplied. */
  limit: number;
  /** Free-text title or dataset-code filter; blank/whitespace counts as unset. */
  query?: string | undefined;
  /** Inclusive end date (`YYYY-MM-DD`); defaults to `fromDate + 90` calendar days. */
  toDate?: string | undefined;
}

/** One paged slice of matching calendar releases plus enrichment metadata. */
export interface ListReleasesResult {
  /** Effective inclusive start date (`YYYY-MM-DD`). */
  fromDate: string;
  /** Non-data-release entries in the same window that matched `query` when `includeArticles` is false. */
  hiddenArticleMatches: number;
  /** Opaque cursor for the next page; omitted on the final page. */
  nextCursor?: string;
  /** Trimmed query string when set; omitted when unset/blank. */
  query?: string;
  /** Releases on this page, deterministically ordered. */
  releases: CalendarRelease[];
  /** Effective inclusive end date (`YYYY-MM-DD`). */
  toDate: string;
  /** Total matching entries across all pages. */
  totalMatches: number;
}
