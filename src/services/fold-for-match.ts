/**
 * @fileoverview Case- and accent-insensitive comparison for Eurostat search and filters.
 * @module services/fold-for-match
 */

/** Lowercase, compatibility-decompose, and drop combining marks: "Zürich" → "zurich". */
export function foldForMatch(text: string): string {
  const lower = text.toLowerCase();
  return /[^\p{ASCII}]/u.test(lower) ? lower.normalize('NFKD').replace(/\p{M}/gu, '') : lower;
}
