/**
 * @fileoverview Text as catalogue search reads it — folding, word-boundary tests, and plural
 * singularization, shared by the catalogue's own text and the dimension value labels it falls
 * back to.
 * @module services/eurostat-catalogue/search-text
 */

import { foldForMatch } from '@/services/fold-for-match.js';

/**
 * Whitespace beside punctuation other than `_`, removed from search text so `Rev.2` finds
 * `Rev. 2` and `2015=100` finds `2015 = 100`. A run is taken whole after a punctuation mark,
 * or from its first blank when one follows it — never retried from inside a run, so the
 * fold is linear in the text length.
 */
const SPACE_BESIDE_PUNCTUATION = /(?<=[^\p{L}\p{N}_\s])\s+|(?<!\s)\s+(?=[^\p{L}\p{N}_\s])/gu;

/** A character that continues a word: a phrase found right after one starts mid-word. */
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** Folded token eligible for singularization: at least four ASCII letters. */
const PLURAL_TOKEN = /^[a-z]{4,}$/;

/** Suffixes whose English plural strictly added `-es` (never bare `-s`). */
const STRICT_ES_SUFFIX = /(?:sses|xes|shes|zzes)$/;

/** `-oe` nouns (length ≥5) whose plural adds bare `-s`, blocking false `-oes → -o` stems (`canoes` → `cano`, `oboes` → `obo`, `shoes` → `sho`). */
const OE_PLURALS: ReadonlySet<string> = new Set([
  'aloes',
  'backhoes',
  'canoes',
  'floes',
  'gumshoes',
  'horseshoes',
  'mistletoes',
  'oboes',
  'overshoes',
  'shoes',
  'sloes',
  'snowshoes',
  'throes',
  'tiptoes',
]);

/**
 * Explicit singulars for irregular and single-`s`/`z` `-es` English nouns whose suffix alone
 * cannot separate `-s` from `-es` without producing garbage stems (`bases` → `bas`, `loses` →
 * `los`, `senses` → `sens`, `gazes` → `gaz`, `theses` → `these`).
 */
const EXPLICIT_SINGULARS: ReadonlyMap<string, readonly string[]> = new Map([
  // Pronoun collision on drop-s ("these") and Greek noun preference ahead of verb/typo forms.
  ['theses', ['thesis']],
  ['analyses', ['analysis', 'analyse']],
  ['diagnoses', ['diagnosis', 'diagnose']],
  // Double-z stem.
  ['quizzes', ['quiz']],
  // Single-s/z English nouns that form plurals with `-es`.
  ['aliases', ['alias']],
  ['apparatuses', ['apparatus']],
  ['atlases', ['atlas']],
  ['biases', ['bias']],
  ['biogases', ['biogas']],
  ['blitzes', ['blitz']],
  ['bonuses', ['bonus']],
  ['bronchuses', ['bronchus']],
  ['buses', ['bus']],
  ['cactuses', ['cactus']],
  ['campuses', ['campus']],
  ['cannabises', ['cannabis']],
  ['canvases', ['canvas']],
  ['censuses', ['census']],
  ['choruses', ['chorus']],
  ['circuses', ['circus']],
  ['citruses', ['citrus']],
  ['consensuses', ['consensus']],
  ['coronaviruses', ['coronavirus']],
  ['corpuses', ['corpus']],
  ['esophaguses', ['esophagus']],
  ['fetuses', ['fetus']],
  ['fezes', ['fez']],
  ['focuses', ['focus']],
  ['foetuses', ['foetus']],
  ['funguses', ['fungus']],
  ['gases', ['gas']],
  ['geniuses', ['genius']],
  ['genuses', ['genus']],
  ['irises', ['iris']],
  ['lenses', ['lens']],
  ['metropolises', ['metropolis']],
  ['minibuses', ['minibus']],
  ['nexuses', ['nexus']],
  ['nucleuses', ['nucleus']],
  ['octopuses', ['octopus']],
  ['oesophaguses', ['oesophagus']],
  ['pancreases', ['pancreas']],
  ['pelvises', ['pelvis']],
  ['pluses', ['plus']],
  ['quartzes', ['quartz']],
  ['radiuses', ['radius']],
  ['sinuses', ['sinus']],
  ['statuses', ['status']],
  ['stimuluses', ['stimulus']],
  ['surpluses', ['surplus']],
  ['syllabuses', ['syllabus']],
  ['topazes', ['topaz']],
  ['trolleybuses', ['trolleybus']],
  ['uteruses', ['uterus']],
  ['viruses', ['virus']],
  ['walruses', ['walrus']],
  ['waltzes', ['waltz']],
]);

/** `text` as search reads it: case and accents folded, whitespace beside punctuation removed. */
export function foldSearchText(text: string): string {
  return foldForMatch(text).replace(SPACE_BESIDE_PUNCTUATION, '');
}

/** Whether `text` has a letter or digit at `index` (false outside string bounds). */
export function isWordCharAt(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) return false;
  const code = text.charCodeAt(index);
  if (code < 128) {
    return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
  }
  return LETTER_OR_DIGIT.test(text.charAt(index));
}

/** Whether `text` has a letter or digit at `at - 1`, so a match at `at` starts mid-word. */
export function continuesWord(text: string, at: number): boolean {
  return isWordCharAt(text, at - 1);
}

/**
 * Next index to resume scanning after a boundary miss at `at`: when `firstIsWord` is true,
 * no word-start match can begin inside the word run covering `at`, so skip past that run in
 * one linear walk; otherwise advance by one character.
 */
export function advancePastWordRun(text: string, at: number, firstIsWord: boolean): number {
  if (!firstIsWord) return at + 1;
  let next = at + 1;
  while (next < text.length && isWordCharAt(text, next)) next += 1;
  return next + 1;
}

/** Whether `needle` occurs in `text` with no letter or digit right before it. */
export function occursAtWordStart(text: string, needle: string): boolean {
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    if (!continuesWord(text, at)) return true;
  }
  return false;
}

/** Whether `needle` occurs in `text` with no letter or digit right before or after it. */
export function occursAsWholeWord(text: string, needle: string): boolean {
  if (!needle) return false;
  const firstIsWord = isWordCharAt(needle, 0);
  for (
    let at = text.indexOf(needle);
    at !== -1;
    at = text.indexOf(needle, advancePastWordRun(text, at, firstIsWord))
  ) {
    if (!continuesWord(text, at) && !isWordCharAt(text, at + needle.length)) return true;
  }
  return false;
}

/**
 * Candidate singular forms of a folded search token, in preference order, or empty when
 * the token is ineligible. Eligible tokens are ≥4 ASCII letters ending in `s` other than
 * `ss`, `us`, or `is`: explicit single-`s`/`z` `-es` nouns, `quizzes`, and `theses`/`analyses`/
 * `diagnoses` resolve first; `-ies` maps to `-y`; for length ≥5, non-`-oe` `-oes` and
 * `-sses`/`-xes`/`-shes`/`-zzes` drop `es`, `-ches` tries dropping `s` then `es`, and single-`s`
 * `-ses` tries dropping `s` then `-sis`; all other eligible tokens drop `s`.
 */
export function singularsOf(token: string): string[] {
  if (
    !PLURAL_TOKEN.test(token) ||
    !token.endsWith('s') ||
    token.endsWith('ss') ||
    token.endsWith('us') ||
    token.endsWith('is')
  ) {
    return [];
  }
  const explicit = EXPLICIT_SINGULARS.get(token);
  if (explicit) return [...explicit];
  if (token.endsWith('ies')) return [`${token.slice(0, -3)}y`];
  const dropS = token.slice(0, -1);
  if (token.length >= 5) {
    if (token.endsWith('oes') && !OE_PLURALS.has(token)) {
      return [token.slice(0, -2)];
    }
    if (STRICT_ES_SUFFIX.test(token)) {
      return [token.slice(0, -2)];
    }
    if (token.endsWith('ches')) {
      return [dropS, token.slice(0, -2)];
    }
    if (token.endsWith('ses')) {
      return [dropS, `${token.slice(0, -3)}sis`];
    }
  }
  return [dropS];
}
