/**
 * @fileoverview Shared earlier-NUTS / statistical-region detection, overlap analysis,
 * notice/format rendering, and linear-time `ESTAT:GEO` codelist XML parsing for
 * `eurostat_query_dataset` and `eurostat_download_dataset`.
 * @module services/eurostat-data/earlier-regions
 */

import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { decodeXmlEntities } from '@/services/xml-entities.js';

/** Observed `geo` codes belonging to an earlier NUTS or statistical region version. */
export interface EarlierRegionGroup {
  codes: string[];
  version: string;
}

/** Earlier-version summary and overlapping marked codes for a single response's observed cells. */
export interface EarlierRegionsAnalysis {
  /** Observed earlier-version `geo` codes grouped by version, sorted ascending by version and code. */
  earlierRegions: EarlierRegionGroup[];
  /**
   * Marked NUTS-shaped `geo` codes that appear beside a newer territorial region
   * of the same 2-letter country prefix and code length in the same period, sorted ascending.
   */
  overlappingCodes: string[];
}

/** Outcome of a best-effort `ESTAT:GEO` codelist load mapping marked codes to their version. */
export type EarlierGeoVersionsResult =
  { checked: true; versions: ReadonlyMap<string, string> } | { checked: false };

/** Maximum overlapping marked codes listed by name in the overlap notice. */
export const OVERLAPPING_CODES_LISTED = 24;

/** Notice appended when `eurostat_download_dataset` could not read the `GEO` codelist. */
export const EARLIER_REGIONS_UNCHECKED_NOTICE =
  'Earlier NUTS region versions could not be checked for this download.';

/**
 * Valid inner text of a trailing earlier-region marker parenthetical.
 * Matches `(NUTS YYYY)`, `(statistical region YYYY)`, and `(former statistical region)`.
 */
const EARLIER_REGION_VERSION =
  /^(?:NUTS \d{4}|statistical region \d{4}|former statistical region)$/;

/**
 * Bounded trailing window covering the longest valid marker (`(statistical region 2021)`, 25 chars).
 * Slicing to this tail keeps extraction O(1) after `trimEnd()`, even on adversarial labels.
 */
const MARKER_TAIL_MAX = 32;

/** Alphanumeric NUTS-shaped region code: 2-letter country prefix + 1..3 alphanumeric chars (length 3..5). */
const NUTS_SHAPED_GEO = /^[A-Z]{2}[A-Z0-9]{1,3}$/;

/**
 * Extra-Regio (`*Z`/`*ZZ`/`*ZZZ`) and Not-regionalised/Unknown (`*X`/`*XX`/`*XXX`) sentinels.
 * Excluded from acting as territorial peers in overlap checks.
 */
const NON_TERRITORIAL_GEO = /^[A-Z]{2}(?:Z{1,3}|X{1,3})$/;

/**
 * Extract the earlier-region version marker from a Eurostat `geo` label, or `undefined` if none.
 *
 * Matches a trailing `(NUTS YYYY)`, `(statistical region YYYY)`, or `(former statistical region)`
 * with optional trailing whitespace and no required space before `(` (covering `FI16` and `UKB`).
 * Eurostat publishes these markers verbatim in English across `EN`, `FR`, and `DE`.
 */
export function extractEarlierRegionVersion(label: string): string | undefined {
  const trimmed = label.trimEnd();
  if (!trimmed.endsWith(')')) return undefined;
  const tail = trimmed.length > MARKER_TAIL_MAX ? trimmed.slice(-MARKER_TAIL_MAX) : trimmed;
  const open = tail.lastIndexOf('(');
  if (open === -1) return undefined;
  const candidate = tail.slice(open + 1, -1);
  return EARLIER_REGION_VERSION.test(candidate) ? candidate : undefined;
}

function isTerritorialNutsCode(code: string): boolean {
  return (
    code.length >= 3 &&
    code.length <= 5 &&
    NUTS_SHAPED_GEO.test(code) &&
    !NON_TERRITORIAL_GEO.test(code)
  );
}

/**
 * Analyze observed `geo` codes grouped by period (or one bucket when the dataset has no `time`
 * dimension) to list earlier region versions and flag possible overlap with newer regions.
 *
 * Returns `undefined` when no observed `geo` code carries an earlier-version marker.
 */
export function analyzeEarlierRegions(
  observedByPeriod: Iterable<Iterable<string>>,
  versionOf: (code: string) => string | undefined,
): EarlierRegionsAnalysis | undefined {
  const resolved = new Map<string, string | null>();
  const lookup = (code: string): string | undefined => {
    const cached = resolved.get(code);
    if (cached !== undefined) return cached ?? undefined;
    const version = versionOf(code);
    resolved.set(code, version ?? null);
    return version;
  };

  const markedObserved = new Map<string, string>();
  const overlapping = new Set<string>();

  for (const periodCodes of observedByPeriod) {
    const newest = new Map<string, number | 'unmarked'>();
    const periodMarked: { code: string; key: string; year: number | undefined }[] = [];

    for (const code of periodCodes) {
      const version = lookup(code);
      if (version !== undefined) markedObserved.set(code, version);
      if (!isTerritorialNutsCode(code)) continue;
      const key = `${code.slice(0, 2)}:${code.length}`;
      if (version === undefined) {
        newest.set(key, 'unmarked');
        continue;
      }

      // Only an unmarked peer establishes that an undated former region is older.
      const year = version === 'former statistical region' ? undefined : Number(version.slice(-4));
      periodMarked.push({ code, key, year });
      const latest = newest.get(key);
      if (year !== undefined && latest !== 'unmarked' && (latest === undefined || year > latest)) {
        newest.set(key, year);
      }
    }

    for (const { code, key, year } of periodMarked) {
      const latest = newest.get(key);
      if (latest === 'unmarked' || (year !== undefined && latest !== undefined && year < latest)) {
        overlapping.add(code);
      }
    }
  }

  if (markedObserved.size === 0) return undefined;

  const byVersion = new Map<string, string[]>();
  for (const [code, version] of markedObserved) {
    let list = byVersion.get(version);
    if (!list) {
      list = [];
      byVersion.set(version, list);
    }
    list.push(code);
  }

  const earlierRegions: EarlierRegionGroup[] = [...byVersion.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([version, codes]) => ({ version, codes: codes.sort() }));

  return {
    earlierRegions,
    overlappingCodes: [...overlapping].sort(),
  };
}

/**
 * Build the overlap notice naming up to {@link OVERLAPPING_CODES_LISTED} overlapping marked codes.
 *
 * States both possibilities (territorial overlap with a newer region beside it vs holding the
 * only figure for its territory in that period) without advising callers to drop marked rows.
 */
export function earlierRegionsOverlapNotice(overlappingCodes: readonly string[]): string {
  const listed = overlappingCodes.slice(0, OVERLAPPING_CODES_LISTED).join(', ');
  const omitted = overlappingCodes.length - OVERLAPPING_CODES_LISTED;
  const suffix = omitted > 0 ? ` (+${omitted.toLocaleString('en-US')} more)` : '';
  return `Earlier NUTS or statistical region codes appear beside newer regions of the same country and level in the same period (${listed}${suffix}; see earlierRegions). An earlier region can cover the same territory as a newer one beside it or hold the only figure for its territory in that period — check which before adding or ranking.`;
}

/** Render every `earlierRegions` group and code on one Markdown line for `content[]` parity. */
export function formatEarlierRegionsLine(groups: readonly EarlierRegionGroup[]): string {
  const parts = groups.map(
    ({ version, codes }) =>
      `${escapeMarkdownInline(version)}: ${codes.map(escapeMarkdownInline).join(', ')}`,
  );
  return `**Earlier region versions:** ${parts.join('; ')}`;
}

/**
 * Copy `text` into an unshared string so a slice from a multi-megabyte XML payload does not
 * pin the whole document in memory on V8 or JavaScriptCore.
 */
function copyOf(text: string): string {
  return [text, ''].join('\n').slice(0, -1);
}

function isXmlSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/** Scan forward from `start` (after `<`) to the closing `>`, honoring attribute quotes. Returns -1 at EOF. */
function findTagEndOrEof(xml: string, start: number): number {
  let quote = 0;
  for (let i = start; i < xml.length; i++) {
    const ch = xml.charCodeAt(i);
    if (quote !== 0) {
      if (ch === quote) quote = 0;
    } else if (ch === 0x22 /* " */ || ch === 0x27 /* ' */) {
      quote = ch;
    } else if (ch === 0x3e /* > */) {
      return i;
    }
  }
  return -1;
}

/** Check whether the local name in `xml[start..end)` (after optional `prefix:`) equals `target`. */
function hasLocalName(xml: string, start: number, end: number, target: string): boolean {
  let colon = -1;
  for (let i = start; i < end; i++) {
    if (xml.charCodeAt(i) === 0x3a /* : */) colon = i;
  }
  const localStart = colon === -1 ? start : colon + 1;
  return end - localStart === target.length && xml.startsWith(target, localStart);
}

/**
 * Read the decoded value of attribute `attrName` within `xml[start..end)` in one linear pass.
 * Returns `undefined` when absent or malformed.
 */
function readAttribute(
  xml: string,
  start: number,
  end: number,
  attrName: string,
): string | undefined {
  let i = start;
  while (i < end) {
    while (i < end && isXmlSpace(xml.charCodeAt(i))) i++;
    if (i >= end) break;
    const nameStart = i;
    while (i < end) {
      const ch = xml.charCodeAt(i);
      if (ch === 0x3d /* = */ || isXmlSpace(ch) || ch === 0x2f /* / */) break;
      i++;
    }
    const nameEnd = i;
    if (nameEnd === nameStart) {
      i++;
      continue;
    }
    while (i < end && isXmlSpace(xml.charCodeAt(i))) i++;
    if (i >= end || xml.charCodeAt(i) !== 0x3d /* = */) continue;
    i++; // skip '='
    while (i < end && isXmlSpace(xml.charCodeAt(i))) i++;
    if (i >= end) break;
    const quote = xml.charCodeAt(i);
    if (quote !== 0x22 /* " */ && quote !== 0x27 /* ' */) {
      while (i < end && !isXmlSpace(xml.charCodeAt(i))) i++;
      continue;
    }
    i++; // skip opening quote
    const valStart = i;
    while (i < end && xml.charCodeAt(i) !== quote) i++;
    if (i >= end) break;
    const valEnd = i;
    i++; // skip closing quote
    if (nameEnd - nameStart === attrName.length && xml.startsWith(attrName, nameStart)) {
      return decodeXmlEntities(xml.slice(valStart, valEnd));
    }
  }
  return undefined;
}

/**
 * Scan SDMX 2.1 `ESTAT:GEO` codelist XML in linear time `O(n)` and retain only the marked
 * `code -> version` map (~1,180 entries, ~45 KB retained) with unshared string copies.
 *
 * Throws on DOCTYPE declarations, zero `<Code>` elements, or an unclosed `<Codelist>` element
 * so truncated or non-codelist bodies are never cached as partial maps.
 */
export function parseEarlierGeoRegionsXml(xml: string): Map<string, string> {
  const versions = new Map<string, string>();
  const versionIntern = new Map<string, string>();
  let cursor = 0;
  let totalCodes = 0;
  let closedCodelist = false;
  let currentCode: string | undefined;
  let currentNamed = true;
  let enNameStart = -1;

  while (cursor < xml.length) {
    const lt = xml.indexOf('<', cursor);
    if (lt === -1) break;

    const ch1 = xml.charCodeAt(lt + 1);
    if (ch1 === 0x21 /* ! */) {
      if (xml.startsWith('<!--', lt)) {
        const close = xml.indexOf('-->', lt + 4);
        if (close === -1) break;
        cursor = close + 3;
        continue;
      }
      if (xml.startsWith('<![CDATA[', lt)) {
        const close = xml.indexOf(']]>', lt + 9);
        if (close === -1) break;
        cursor = close + 3;
        continue;
      }
      if (/^<!DOCTYPE\b/i.test(xml.slice(lt, lt + 10))) {
        throw new Error('GEO codelist XML must not contain a DOCTYPE');
      }
      const close = findTagEndOrEof(xml, lt + 2);
      if (close === -1) break;
      cursor = close + 1;
      continue;
    }
    if (ch1 === 0x3f /* ? */) {
      const close = xml.indexOf('?>', lt + 2);
      if (close === -1) break;
      cursor = close + 2;
      continue;
    }

    const gt = ch1 === 0x2f /* / */ ? xml.indexOf('>', lt + 2) : findTagEndOrEof(xml, lt + 1);
    if (gt === -1) break;
    cursor = gt + 1;

    let tagStart = lt + 1;
    while (tagStart < gt && isXmlSpace(xml.charCodeAt(tagStart))) tagStart++;
    if (tagStart >= gt) continue;

    const closing = xml.charCodeAt(tagStart) === 0x2f; /* / */
    if (closing) tagStart++;
    while (tagStart < gt && isXmlSpace(xml.charCodeAt(tagStart))) tagStart++;

    let tagEnd = gt;
    while (tagEnd > tagStart && isXmlSpace(xml.charCodeAt(tagEnd - 1))) tagEnd--;
    const selfClosing = !closing && tagEnd > tagStart && xml.charCodeAt(tagEnd - 1) === 0x2f;
    if (selfClosing) tagEnd--;

    let nameEnd = tagStart;
    while (nameEnd < tagEnd && !isXmlSpace(xml.charCodeAt(nameEnd))) nameEnd++;
    if (nameEnd === tagStart) continue;

    if (closing) {
      if (
        enNameStart !== -1 &&
        currentCode !== undefined &&
        !currentNamed &&
        hasLocalName(xml, tagStart, nameEnd, 'Name')
      ) {
        const rawLabel = decodeXmlEntities(xml.slice(enNameStart, lt)).trim();
        const version = extractEarlierRegionVersion(rawLabel);
        if (version !== undefined) {
          let interned = versionIntern.get(version);
          if (interned === undefined) {
            interned = copyOf(version);
            versionIntern.set(interned, interned);
          }
          versions.set(copyOf(currentCode), interned);
        }
        currentNamed = true;
        enNameStart = -1;
      } else if (currentCode !== undefined && hasLocalName(xml, tagStart, nameEnd, 'Code')) {
        currentCode = undefined;
        currentNamed = true;
        enNameStart = -1;
      } else if (hasLocalName(xml, tagStart, nameEnd, 'Codelist')) {
        closedCodelist = true;
      }
      continue;
    }

    if (hasLocalName(xml, tagStart, nameEnd, 'Code')) {
      enNameStart = -1;
      const id = readAttribute(xml, nameEnd, tagEnd, 'id');
      if (id !== undefined && id.length > 0) {
        totalCodes++;
        if (selfClosing) {
          currentCode = undefined;
          currentNamed = true;
        } else {
          currentCode = id;
          currentNamed = false;
        }
      } else {
        currentCode = undefined;
        currentNamed = true;
      }
    } else if (
      !selfClosing &&
      currentCode !== undefined &&
      !currentNamed &&
      hasLocalName(xml, tagStart, nameEnd, 'Name')
    ) {
      const lang = readAttribute(xml, nameEnd, tagEnd, 'xml:lang');
      if (lang?.toLowerCase() === 'en') {
        enNameStart = gt + 1;
      }
    }
  }

  if (totalCodes === 0 || !closedCodelist) {
    throw new Error('GEO codelist XML was incomplete or contained no Code elements');
  }
  return versions;
}
