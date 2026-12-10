/**
 * @fileoverview Dimension-filter normalization shared by the Statistics API query and the
 * SDMX bulk download, so both tools agree on which filters restrict a request, and the
 * check that names the filter keys a dataset has no dimension for.
 * @module services/eurostat-filters
 */

import { isComextDataset } from '@/services/eurostat-hosts.js';

/** Split comma and plus lists into trimmed codes. Blank and plus-only filters are unset. */
export function normalizeFilters(filters: Record<string, string[]>): Record<string, string[]> {
  const applied: Record<string, string[]> = Object.create(null);
  for (const [key, values] of Object.entries(filters)) {
    const set = values.flatMap((value) => {
      const codes = value
        .split(/[,+]/)
        .map((code) => code.trim())
        .filter(Boolean);
      // Keep delimiter-only commas as an invalid code so they cannot widen the request.
      return codes.length === 0 && value.includes(',') ? [value.replace(/[\s+]/g, '')] : codes;
    });
    if (set.length > 0) applied[key] = set;
  }
  return applied;
}

const MAIN_GEO_ALIASES = new Map([
  ['GR', 'EL'],
  ['GB', 'UK'],
]);

/** Apply main Eurostat geo aliases and explain each distinct rewrite. Comext uses literal codes. */
export function normalizeDatasetFilters(
  datasetCode: string,
  input: Record<string, string[]>,
): { filters: Record<string, string[]>; notices: string[] } {
  const filters = normalizeFilters(input);
  const notices = new Set<string>();
  if (!isComextDataset(datasetCode)) {
    for (const [key, codes] of Object.entries(filters)) {
      if (key.toLowerCase() !== 'geo') continue;
      filters[key] = codes.map((code) => {
        const canonical = MAIN_GEO_ALIASES.get(code);
        if (canonical === undefined) return code;
        notices.add(`Applied Eurostat geo code ${canonical} for ${code}.`);
        return canonical;
      });
    }
  }
  return { filters, notices: [...notices] };
}

/**
 * The filter keys that name no dimension in `dimensionOrder`, compared in any case, in
 * the order given. The caller leaves out keys it accepts outside the dimension key (the
 * query's `time` filter).
 */
export function unknownFilterKeys(dimensionOrder: string[], keys: string[]): string[] {
  const known = new Set(dimensionOrder.map((dim) => dim.toLowerCase()));
  return keys.filter((key) => !known.has(key.toLowerCase()));
}

/** The error sentence naming every unknown filter key and the dataset's dimensions in key order. */
export function unknownDimensionsMessage(unknown: string[], dimensionOrder: string[]): string {
  return `Filter names ${unknown.map((key) => `"${key}"`).join(', ')}, which ${unknown.length === 1 ? 'is not a dimension' : 'are not dimensions'} of this dataset. Filterable dimensions, in key order: ${dimensionOrder.join(', ')}.`;
}
