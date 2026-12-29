/**
 * @fileoverview Case-, accent-, quote-, dash-, and Latin-letter-insensitive comparison for
 * Eurostat search and filters.
 * @module services/fold-for-match
 */

const NON_ASCII = /[^\p{ASCII}]/u;
const COMBINING_MARKS = /\p{M}/gu;

/**
 * Post-NFKD replacements for typographic quotes, dashes/minus, and non-decomposing Latin letters.
 * `ß` is intentionally absent so German sharp s stays distinct from `ss`.
 */
const FOLD_CHAR_MAP: ReadonlyMap<string, string> = new Map([
  ['\u2018', "'"], // ‘
  ['\u2019', "'"], // ’
  ['\u201b', "'"], // ‛
  ['\u201c', '"'], // “
  ['\u201d', '"'], // ”
  ['\u201e', '"'], // „
  ['\u2010', '-'], // ‐ (also NFKD output of U+2011 non-breaking hyphen)
  ['\u2011', '-'], // ‑
  ['\u2012', '-'], // ‒
  ['\u2013', '-'], // –
  ['\u2014', '-'], // —
  ['\u2015', '-'], // ―
  ['\u2212', '-'], // −
  ['\u0142', 'l'], // ł
  ['\u00f8', 'o'], // ø
  ['\u0111', 'd'], // đ
  ['\u00f0', 'd'], // ð
  ['\u0127', 'h'], // ħ
  ['\u0131', 'i'], // ı
  ['\u00e6', 'ae'], // æ
  ['\u00fe', 'th'], // þ
]);

const FOLD_CHARS =
  /[\u2018\u2019\u201b\u201c\u201d\u201e\u2010-\u2015\u2212\u0142\u00f8\u0111\u00f0\u0127\u0131\u00e6\u00fe]/g;

/**
 * Lowercase, compatibility-decompose, strip combining marks, and fold typographic quotes,
 * dashes, and non-decomposing Latin letters (`ł`, `ø`, `đ`, `ð`, `ħ`, `ı`, `æ`, `þ`):
 * `"Łódzkie"` → `"lodzkie"`, `"Valle d’Aosta"` → `"valle d'aosta"`. Keeps `ß` distinct.
 */
export function foldForMatch(text: string): string {
  const lower = text.toLowerCase();
  if (!NON_ASCII.test(lower)) return lower;
  return lower
    .normalize('NFKD')
    .replace(COMBINING_MARKS, '')
    .replace(FOLD_CHARS, (ch) => FOLD_CHAR_MAP.get(ch) ?? ch);
}
