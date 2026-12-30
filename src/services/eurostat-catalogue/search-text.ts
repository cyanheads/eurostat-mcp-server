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

/**
 * Plural/singular pairs reviewed in Eurostat's English catalogue. A suffix alone
 * is weak evidence when we already have results: news/new, securities/security,
 * and acronym pairs such as AIDS/aid name different subjects. The broader
 * last-resort retry below deliberately does not depend on this vocabulary.
 */
const CATALOGUE_PLURALS = new Set(
  `
    abortions absences accidents accommodations accounts actions activities adults
    advertisements aggregates airports animals applicants applications areas arrangements
    arrivals assets assumptions authorisations averages balances banks barriers beds
    beneficiaries benefits berths births bonds borders bovines branches breakdowns
    buildings calculations cancers candidates capacities cards cars categories
    causes censuses cereals chains changes channels chemicals chickens cities classes clients
    codes coefficients communications components computers concentrations
    conditions connections consequences consultations consumers contacts containers contracts
    contributions contributors costs countries courses courts cows credits crimes crops
    cruises currencies curves customers dairies days deaths debits debts decisions dentists
    departures difficulties dimensions disabilities discharges diseases districts divorces
    domains drinks dwellings economies effects emergencies emissions employees enrolments
    enterprises entities estimates evenings events examinations expenditures experiences
    exports facilities factors families farms fats females fields fisheries floors flowers
    flows footprints forests forms fruits fuels functionalities functions gaps gases goals
    goats governments graduations grapes groups guarantees hectares hens
    holders holidays hospitals hours households impacts imports incentives indexes
    indicators industries inequalities infrastructures inhabitants injuries
    innovations inputs institutions intensities interactions interests inventories
    investments items jobs languages levels limitations lines loans locations losses machines
    males managers marriages materials measurements measures medicines meetings melons
    members meters methods migrants millions minors mismatches modes modules months mortgages
    mothers motivations movements needs networks nutrients
    objectives obligations obstacles offences offenders oilseeds olives operations operators
    opportunities orchards orders outcomes parents parliaments
    participants partners passengers patents patients patterns payments pears pensions
    perceptions performances permits perpetrators persons perspectives pesticides pigs
    pipelines places plantations plants platforms policies pollutants populations ports
    positions possibilities potatoes practices prices prisoners probabilities problems
    procedures processes producers products profiles programmes
    projections providers provisions pupils purchases purposes qualifications quantiles
    quantities railways rates reasons receipts recipients regions regulations relationships
    renewables rents requests residents resources responses responsibilities
    results returns revenues risks rivers roads salaries savings schemes screenings seas
    seats sectors seeds services severities sheets shifts sites sizes
    skills sources sows specialists states stocks strategies strawberries students
    substances suicides suppliers surfaces surveys systems tables targets tasks taxes
    teachers techniques technologies thousands thresholds tonnes tools totals tourists
    tracks traders trades trains transactions transfers transitions trips types typologies
    units users uses vacancies values variables varieties vegetables vehicles vessels victims
    vines vineyards visits volumes wages walls wastes waters waterways websites weeks
    weights wines workers years yields youths
  `
    .trim()
    .split(/\s+/),
);

/** Whole-word alternatives for a query that already matches catalogue text. */
export function catalogueSingulars(tokens: readonly string[]): Map<string, string[]> {
  const forms = new Map<string, string[]>();
  for (const token of tokens) {
    if (CATALOGUE_PLURALS.has(token)) forms.set(token, singularsOf(token));
  }
  return forms;
}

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
