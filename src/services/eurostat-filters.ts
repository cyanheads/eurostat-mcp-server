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

/**
 * Main-host geographic dimensions whose Eurostat codelists use `EL` (Greece) and `UK`
 * (United Kingdom) with zero `GR*`/`GB*` collisions across all global codelists and live
 * datasets. Excluded on purpose: Comext (`DS-*`), `product`, `rawmat`, `material` (`GR`
 * = natural graphite), and `crudeoil` (`GR_MSC`).
 */
const MAIN_GEO_DIMENSIONS = new Set([
  'geo',
  'partner',
  'citizen',
  'c_birth',
  'c_resid',
  'resid',
  'c_dest',
  'c_orig',
  'c_load',
  'c_unload',
  'c_exp',
  'c_imp',
  'c_ctrl',
  'c_regis',
  'c_cabot',
  'c_trans',
  'par_mar',
  'rep_mar',
  'natvessr',
  'cities',
  'metroreg',
  'rbd',
  'rep_airp',
  'airp_pr',
  'net_seg',
  'net_seg10',
  'net_seg15',
  'net_seg20',
]);

/** Whether main-host `GR`/`GB` → `EL`/`UK` aliasing applies to `dimension` of `datasetCode`. */
function usesMainGeoAliases(datasetCode: string, dimension: string): boolean {
  return !isComextDataset(datasetCode.trim()) && MAIN_GEO_DIMENSIONS.has(dimension.toLowerCase());
}

/**
 * Apply main Eurostat geographic `GR`/`GB` → `EL`/`UK` aliases (any case) across the
 * collision-free geographic dimensions and explain each distinct `(dimension, canonical)`
 * rewrite. Comext (`DS-*`), non-geographic dimensions, and prefixed filter values stay literal.
 */
export function normalizeDatasetFilters(
  datasetCode: string,
  input: Record<string, string[]>,
): { filters: Record<string, string[]>; notices: string[] } {
  const filters = normalizeFilters(input);
  const notices = new Map<string, string>();
  for (const [key, codes] of Object.entries(filters)) {
    if (!usesMainGeoAliases(datasetCode, key)) continue;
    const dim = key.toLowerCase();
    filters[key] = codes.map((code) => {
      const canonical = MAIN_GEO_ALIASES.get(code.toUpperCase());
      if (canonical === undefined) return code;
      const noticeKey = `${dim}:${canonical}`;
      if (!notices.has(noticeKey)) {
        notices.set(noticeKey, `Applied Eurostat ${dim} code ${canonical} for ${code}.`);
      }
      return canonical;
    });
  }
  return { filters, notices: [...notices.values()] };
}

/**
 * Rewrite a leading `GR`/`GB` (any case) in `code_prefix` to Eurostat's `EL`/`UK` on
 * main-host geographic dimensions, returning the trimmed prefix and any rewrite notice.
 * Dotted prefixes stay untouched so dotted-prefix advice runs without a misleading rewrite.
 */
export function resolveCodePrefixAlias(
  datasetCode: string,
  dimension: string,
  codePrefix: string,
): { prefix: string; notice?: string } {
  const trimmed = codePrefix.trim();
  if (!usesMainGeoAliases(datasetCode, dimension) || trimmed.length < 2 || trimmed.includes('.')) {
    return { prefix: trimmed };
  }
  const canonical = MAIN_GEO_ALIASES.get(trimmed.slice(0, 2).toUpperCase());
  if (canonical === undefined) return { prefix: trimmed };
  const resolved = `${canonical}${trimmed.slice(2).toUpperCase()}`;
  return {
    prefix: resolved,
    notice: `Applied Eurostat ${dimension.toLowerCase()} code prefix ${resolved} for ${trimmed}.`,
  };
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
