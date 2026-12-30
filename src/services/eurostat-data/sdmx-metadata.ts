/**
 * @fileoverview Dataset-scoped SDMX 2.1 structure and content-constraint parser.
 * @module services/eurostat-data/sdmx-metadata
 */

import { decodeXmlEntities } from '@/services/xml-entities.js';
import type { DatasetMeta, DatasetNote, DatasetStatus, DimensionValue, GeoLevel } from './types.js';

interface XmlNode {
  attributes: Record<string, string>;
  children: XmlNode[];
  name: string;
  qualifiedName: string;
  text: string;
}

interface DimensionDefinition {
  code: string;
  codelistId?: string;
  /** True for the `TimeDimension` element, which the positional series key never includes. */
  isTime: boolean;
  label: string;
  position: number;
}

export interface SdmxDatasetMetadata {
  geoLevelsByCode: Record<string, GeoLevel>;
  meta: DatasetMeta;
  valuesByDimension: Record<string, DimensionValue[]>;
}

interface SdmxCodeDefinition {
  label: string;
  level?: string;
}

function localName(qualifiedName: string): string {
  return qualifiedName.slice(qualifiedName.lastIndexOf(':') + 1);
}

function findTagEnd(xml: string, start: number): number {
  let quote: '"' | "'" | undefined;
  for (let index = start; index < xml.length; index++) {
    const char = xml[index];
    if (quote) {
      if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return index;
    }
  }
  throw new Error('Unterminated XML tag');
}

function currentNode(stack: XmlNode[]): XmlNode {
  const current = stack.at(-1);
  if (!current) throw new Error('XML parser lost its document root');
  return current;
}

/** Parse only ordinary XML syntax; DTDs and custom entities are deliberately unsupported. */
function parseXml(xml: string): XmlNode {
  const root: XmlNode = {
    attributes: {},
    children: [],
    name: '#document',
    qualifiedName: '#document',
    text: '',
  };
  const stack = [root];
  let cursor = 0;

  while (cursor < xml.length) {
    const opening = xml.indexOf('<', cursor);
    if (opening === -1) {
      currentNode(stack).text += decodeXmlEntities(xml.slice(cursor));
      break;
    }
    if (opening > cursor) currentNode(stack).text += decodeXmlEntities(xml.slice(cursor, opening));

    if (xml.startsWith('<!--', opening)) {
      const end = xml.indexOf('-->', opening + 4);
      if (end === -1) throw new Error('Unterminated XML comment');
      cursor = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', opening)) {
      const end = xml.indexOf(']]>', opening + 9);
      if (end === -1) throw new Error('Unterminated CDATA section');
      currentNode(stack).text += xml.slice(opening + 9, end);
      cursor = end + 3;
      continue;
    }
    if (xml.startsWith('<?', opening)) {
      const end = xml.indexOf('?>', opening + 2);
      if (end === -1) throw new Error('Unterminated XML declaration');
      cursor = end + 2;
      continue;
    }
    if (/^<!DOCTYPE\b/i.test(xml.slice(opening, opening + 10))) {
      throw new Error('SDMX XML must not contain a DOCTYPE');
    }
    if (xml.startsWith('<!', opening)) {
      const end = findTagEnd(xml, opening + 2);
      cursor = end + 1;
      continue;
    }

    const end = findTagEnd(xml, opening + 1);
    const rawTag = xml.slice(opening + 1, end).trim();
    if (rawTag.startsWith('/')) {
      const closingName = rawTag.slice(1).trim();
      const node = stack.pop();
      if (!node || node.qualifiedName !== closingName) {
        throw new Error(`Mismatched XML closing tag: ${closingName}`);
      }
      cursor = end + 1;
      continue;
    }

    const selfClosing = rawTag.endsWith('/');
    const body = selfClosing ? rawTag.slice(0, -1).trimEnd() : rawTag;
    const nameEnd = body.search(/\s/);
    const qualifiedName = nameEnd === -1 ? body : body.slice(0, nameEnd);
    const attributes: Record<string, string> = {};
    const attributeSource = nameEnd === -1 ? '' : body.slice(nameEnd + 1);
    const attributePattern = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    for (const match of attributeSource.matchAll(attributePattern)) {
      const attributeName = match[1];
      if (attributeName) attributes[attributeName] = decodeXmlEntities(match[2] ?? match[3] ?? '');
    }

    const node: XmlNode = {
      attributes,
      children: [],
      name: localName(qualifiedName),
      qualifiedName,
      text: '',
    };
    currentNode(stack).children.push(node);
    if (!selfClosing) stack.push(node);
    cursor = end + 1;
  }

  if (stack.length !== 1) throw new Error('Unclosed XML tag');
  return root;
}

function children(node: XmlNode, name: string): XmlNode[] {
  return node.children.filter((child) => child.name === name);
}

function descendants(node: XmlNode, name: string): XmlNode[] {
  const matches: XmlNode[] = [];
  const pending = [...node.children].reverse();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) continue;
    if (current.name === name) matches.push(current);
    for (let index = current.children.length - 1; index >= 0; index--) {
      const child = current.children[index];
      if (child) pending.push(child);
    }
  }
  return matches;
}

function firstDescendant(node: XmlNode, name: string): XmlNode | undefined {
  return descendants(node, name)[0];
}

function nodeText(node: XmlNode | undefined): string | undefined {
  if (!node) return undefined;
  const text = [node.text, ...node.children.map((child) => nodeText(child) ?? '')].join('').trim();
  return text || undefined;
}

function isEnglish(node: XmlNode): boolean {
  return (node.attributes['xml:lang'] ?? node.attributes.lang)?.toLowerCase() === 'en';
}

function localizedName(node: XmlNode): string | undefined {
  const names = children(node, 'Name');
  const english = names.find(isEnglish);
  return nodeText(english ?? names[0]);
}

const HTML_ENTITY = /&(#x[\da-f]+|#\d+|amp|apos|gt|lt|mdash|nbsp|ndash|quot);/gi;

const HTML_NAMED_ENTITIES: Readonly<Record<string, string>> = {
  mdash: '\u2014',
  nbsp: ' ',
  ndash: '\u2013',
};

/** Decode HTML named entities Eurostat emits (`&nbsp;`, `&ndash;`, `&mdash;`) plus XML/numeric entities in one pass. */
function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(HTML_ENTITY, (entity, token: string) => {
    const named = HTML_NAMED_ENTITIES[token.toLowerCase()];
    if (named !== undefined) return named;
    return decodeXmlEntities(entity);
  });
}

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiAlnum(code: number): boolean {
  return isAsciiAlpha(code) || (code >= 0x30 && code <= 0x39);
}

function isHttpUrl(value: string): boolean {
  if (/[\r\n]/.test(value)) return false;
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/** Single-pass attribute scan for `<a ...>` returning its decoded `http(s)` `href`, if valid. */
function extractAnchorHref(attrSource: string): string | undefined {
  let i = 0;
  const len = attrSource.length;
  while (i < len) {
    while (i < len && (isAsciiWhitespace(attrSource.charCodeAt(i)) || attrSource[i] === '/')) i++;
    if (i >= len) break;

    const nameStart = i;
    while (
      i < len &&
      !isAsciiWhitespace(attrSource.charCodeAt(i)) &&
      attrSource[i] !== '=' &&
      attrSource[i] !== '/'
    ) {
      i++;
    }
    const name = attrSource.slice(nameStart, i).toLowerCase();

    while (i < len && isAsciiWhitespace(attrSource.charCodeAt(i))) i++;
    if (i >= len || attrSource[i] !== '=') continue;
    i++;
    while (i < len && isAsciiWhitespace(attrSource.charCodeAt(i))) i++;
    if (i >= len) break;

    let rawValue: string;
    const quote = attrSource[i];
    if (quote === '"' || quote === "'") {
      i++;
      const valueStart = i;
      const close = attrSource.indexOf(quote, i);
      if (close === -1) {
        rawValue = attrSource.slice(valueStart);
        i = len;
      } else {
        rawValue = attrSource.slice(valueStart, close);
        i = close + 1;
      }
    } else {
      const valueStart = i;
      while (i < len && !isAsciiWhitespace(attrSource.charCodeAt(i))) i++;
      rawValue = attrSource.slice(valueStart, i);
    }

    if (name === 'href') {
      const decoded = decodeHtmlEntities(rawValue).trim();
      return isHttpUrl(decoded) ? decoded : undefined;
    }
  }
  return undefined;
}

/**
 * Single-pass O(n) whitespace normalizer: maps U+00A0/U+202F/tabs to ASCII space, drops U+FEFF,
 * trims spaces around line breaks, collapses runs of horizontal spaces to one and 3+ newlines to two.
 */
function collapseWhitespace(text: string): string {
  const parts: string[] = [];
  let hasOutput = false;
  let pendingNewlines = 0;
  let pendingSpace = false;
  const len = text.length;

  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === 0xfeff) continue;
    if (code === 0x0a || code === 0x0d) {
      if (code === 0x0d && text.charCodeAt(i + 1) === 0x0a) i++;
      if (hasOutput && pendingNewlines < 2) pendingNewlines++;
      pendingSpace = false;
      continue;
    }
    if (
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0b ||
      code === 0x0c ||
      code === 0x00a0 ||
      code === 0x202f
    ) {
      if (hasOutput && pendingNewlines === 0) pendingSpace = true;
      continue;
    }

    const start = i;
    while (i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (
        next === 0x20 ||
        next === 0x09 ||
        next === 0x0a ||
        next === 0x0d ||
        next === 0x0b ||
        next === 0x0c ||
        next === 0x00a0 ||
        next === 0x202f ||
        next === 0xfeff
      ) {
        break;
      }
      i++;
    }

    if (hasOutput) {
      if (pendingNewlines === 2) parts.push('\n\n');
      else if (pendingNewlines === 1) parts.push('\n');
      else if (pendingSpace) parts.push(' ');
    }
    parts.push(text.slice(start, i + 1));
    hasOutput = true;
    pendingNewlines = 0;
    pendingSpace = false;
  }

  return parts.join('');
}

function isLeadingOrTrailingSpace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x00a0 ||
    code === 0x202f
  );
}

/**
 * Convert an XML-decoded Eurostat HTML description to clean plain text in linear O(n) time.
 *
 * Converts HTML tags before decoding double-encoded HTML/XML entities so literal comparisons
 * like `&gt;40` or `&lt;5` are never misparsed as tags. Returns `undefined` when blank.
 */
export function normalizeDescriptionHtml(input: string): string | undefined {
  const out: string[] = [];
  let activeAnchor: { chunks: string[]; href: string | undefined } | undefined;

  const emitRaw = (chunk: string) => {
    (activeAnchor ? activeAnchor.chunks : out).push(chunk);
  };
  const emitDecoded = (chunk: string) => {
    if (chunk) emitRaw(decodeHtmlEntities(chunk));
  };

  const flushAnchor = (withHref: boolean) => {
    if (!activeAnchor) return;
    const { chunks, href } = activeAnchor;
    activeAnchor = undefined;
    const raw = chunks.join('');
    if (!withHref || !href) {
      out.push(raw);
      return;
    }
    const leadSpace = raw.length > 0 && isLeadingOrTrailingSpace(raw.charCodeAt(0));
    const trailSpace = raw.length > 0 && isLeadingOrTrailingSpace(raw.charCodeAt(raw.length - 1));
    const text = collapseWhitespace(raw);
    const rendered = !text ? href : text === href ? text : `${text} (${href})`;
    if (leadSpace) out.push(' ');
    out.push(rendered);
    if (trailSpace) out.push(' ');
  };

  let i = 0;
  let commentEndHint = -2;
  const len = input.length;
  while (i < len) {
    const lt = input.indexOf('<', i);
    if (lt === -1) {
      emitDecoded(input.slice(i));
      break;
    }
    if (lt > i) emitDecoded(input.slice(i, lt));

    if (input.startsWith('<!--', lt)) {
      if (commentEndHint !== -1 && commentEndHint < lt + 4) {
        commentEndHint = input.indexOf('-->', lt + 4);
      }
      if (commentEndHint !== -1) {
        i = commentEndHint + 3;
        continue;
      }
      emitRaw('<!--');
      i = lt + 4;
      continue;
    }

    const next = input.charCodeAt(lt + 1);
    const isClosing = next === 0x2f;
    const nameStart = isClosing ? lt + 2 : lt + 1;
    if (nameStart >= len || !isAsciiAlpha(input.charCodeAt(nameStart))) {
      emitRaw('<');
      i = lt + 1;
      continue;
    }

    let j = nameStart + 1;
    while (j < len && isAsciiAlnum(input.charCodeAt(j))) j++;
    const tag = input.slice(nameStart, j).toLowerCase();

    if (isClosing) {
      let k = j;
      while (k < len && isAsciiWhitespace(input.charCodeAt(k))) k++;
      if (k < len && input[k] === '>') {
        if (tag === 'a') flushAnchor(true);
        else if (tag === 'p' || tag === 'ul' || tag === 'ol' || tag === 'tr' || tag === 'table') {
          emitRaw('\n\n');
        }
        i = k + 1;
        continue;
      }
      if (tag === 'a' && activeAnchor && j < len && input[j] === '.') {
        // Malformed Eurostat closing tag `</a.` (e.g. TAI11): close the link before the period.
        flushAnchor(true);
        i = j;
        continue;
      }
      emitDecoded(input.slice(lt, k));
      i = k;
      continue;
    }

    if (j >= len) {
      emitDecoded(input.slice(lt));
      break;
    }
    const afterName = input.charCodeAt(j);
    if (afterName !== 0x3e && afterName !== 0x2f && !isAsciiWhitespace(afterName)) {
      emitDecoded(input.slice(lt, j));
      i = j;
      continue;
    }

    let k = j;
    let quote = 0;
    let quoteStart = -1;
    let foundGt = -1;
    let hitLt = -1;
    while (k < len) {
      const code = input.charCodeAt(k);
      if (quote !== 0) {
        if (code === quote) quote = 0;
      } else if (code === 0x22 || code === 0x27) {
        quote = code;
        quoteStart = k;
      } else if (code === 0x3e) {
        foundGt = k;
        break;
      } else if (code === 0x3c) {
        hitLt = k;
        break;
      }
      k++;
    }

    if (foundGt === -1) {
      if (quote !== 0) {
        emitDecoded(input.slice(lt, quoteStart + 1));
        i = quoteStart + 1;
      } else if (hitLt !== -1) {
        emitDecoded(input.slice(lt, hitLt));
        i = hitLt;
      } else {
        emitDecoded(input.slice(lt));
        break;
      }
      continue;
    }

    if (tag === 'a') {
      flushAnchor(false);
      activeAnchor = { href: extractAnchorHref(input.slice(j, foundGt)), chunks: [] };
    } else if (tag === 'br') {
      emitRaw('\n');
    } else if (tag === 'li') {
      emitRaw('\n- ');
    } else if (tag === 'p') {
      emitRaw('\n\n');
    }
    i = foundGt + 1;
  }

  flushAnchor(false);
  const normalized = collapseWhitespace(out.join(''));
  return normalized || undefined;
}

/** Direct English `<c:Description>` child of `<s:Dataflow>`, normalized to plain text. */
function dataflowDescription(dataflow: XmlNode): string | undefined {
  for (const node of children(dataflow, 'Description')) {
    if (!isEnglish(node)) continue;
    const raw = nodeText(node);
    if (!raw) continue;
    const normalized = normalizeDescriptionHtml(raw);
    if (normalized) return normalized;
  }
  return undefined;
}

const REPLACEMENT_PREFIX = 'this dataset is ';

const REPLACEMENT_TAILS = ['no longer updated', 'discontinued'] as const;

const REPLACED_BY_MARKER = 'replaced by';

function isDatasetCodeChar(code: number): boolean {
  return (
    isAsciiAlnum(code) ||
    code === 0x5f || // _
    code === 0x24 || // $
    code === 0x2d // -
  );
}

/** Lowercase ASCII letters only, keeping UTF-16 code-unit offsets 1:1 with `text`. */
function toAsciiLowerCase(text: string): string {
  return text.replace(/[A-Z]+/g, (run) => run.toLowerCase());
}

/**
 * Extract a replacement dataset code from a normalized English description in linear O(n) time.
 *
 * Scans sentence-by-sentence (bounded by `.`, a paragraph break `\n\n`, or end of text) for
 * `this dataset is no longer updated` or `this dataset is discontinued` followed by
 * `replaced by [dataset ]<code>` (case-insensitive). Every search cursor advances monotonically
 * via a single prefix `indexOf` scan, so each character is visited at most a constant number of
 * times across both Bun and Node/V8.
 */
export function extractReplacementDataset(description: string | undefined): string | undefined {
  if (!description) return undefined;
  const lower = toAsciiLowerCase(description);
  const len = lower.length;
  const [tail1, tail2] = REPLACEMENT_TAILS;

  let repPos = lower.indexOf(REPLACED_BY_MARKER, 0);
  if (repPos === -1) return undefined;
  let nextDot = -2;
  let nextPara = -2;
  let cursor = 0;

  while (cursor < len && repPos !== -1) {
    const triggerPos = lower.indexOf(REPLACEMENT_PREFIX, cursor);
    if (triggerPos === -1) return undefined;

    const afterPrefix = triggerPos + REPLACEMENT_PREFIX.length;
    let tailLen = 0;
    if (lower.startsWith(tail1, afterPrefix)) tailLen = tail1.length;
    else if (lower.startsWith(tail2, afterPrefix)) tailLen = tail2.length;
    else {
      // `REPLACEMENT_PREFIX` has no self-overlap, so jumping past it cannot skip a match.
      cursor = afterPrefix;
      continue;
    }

    const afterTrigger = afterPrefix + tailLen;
    const leftOk = triggerPos === 0 || !isAsciiAlpha(lower.charCodeAt(triggerPos - 1));
    const rightOk = afterTrigger === len || !isAsciiAlpha(lower.charCodeAt(afterTrigger));
    if (!leftOk || !rightOk) {
      cursor = afterPrefix;
      continue;
    }

    if (nextDot !== -1 && nextDot < afterTrigger) nextDot = lower.indexOf('.', afterTrigger);
    if (nextPara !== -1 && nextPara < afterTrigger) nextPara = lower.indexOf('\n\n', afterTrigger);
    const sentenceEnd = Math.min(nextDot === -1 ? len : nextDot, nextPara === -1 ? len : nextPara);

    if (repPos < afterTrigger) repPos = lower.indexOf(REPLACED_BY_MARKER, afterTrigger);

    while (repPos !== -1 && repPos < sentenceEnd) {
      const beforeRepOk = repPos > afterTrigger && !isAsciiAlnum(lower.charCodeAt(repPos - 1));
      let p = repPos + REPLACED_BY_MARKER.length;
      const afterRepSpace = p < sentenceEnd && isAsciiWhitespace(lower.charCodeAt(p));
      if (beforeRepOk && afterRepSpace) {
        while (p < sentenceEnd && isAsciiWhitespace(lower.charCodeAt(p))) p++;
        if (
          lower.startsWith('dataset', p) &&
          (p + 7 === sentenceEnd || !isDatasetCodeChar(lower.charCodeAt(p + 7)))
        ) {
          p += 7;
          while (p < sentenceEnd && isAsciiWhitespace(lower.charCodeAt(p))) p++;
        }
        if (p < sentenceEnd && isAsciiAlnum(lower.charCodeAt(p))) {
          let codeEnd = p + 1;
          while (codeEnd < sentenceEnd && isDatasetCodeChar(lower.charCodeAt(codeEnd))) {
            codeEnd++;
          }
          while (codeEnd > p && lower.charCodeAt(codeEnd - 1) === 0x2d) codeEnd--;
          // Do not read a URL scheme (`https://...`) as a dataset code.
          if (codeEnd > p && !description.startsWith(':', codeEnd)) {
            return description.slice(p, codeEnd);
          }
        }
      }
      repPos = lower.indexOf(REPLACED_BY_MARKER, repPos + REPLACED_BY_MARKER.length);
    }

    cursor = sentenceEnd + (sentenceEnd === nextPara ? 2 : 1);
  }

  return undefined;
}

/**
 * Read lightweight dataset status (`UPDATE_DATA` timestamp, `ESMS_HTML` metadata URL,
 * and any replacement dataset named in the direct English `<c:Description>`) from a
 * single-dataset SDMX 2.1 dataflow response (`sdmx/2.1/dataflow/ESTAT/{code}?references=none`).
 */
export function parseSdmxDataflowStatus(xml: string, datasetCode: string): DatasetStatus {
  const root = parseXml(xml);
  const dataflow = descendants(root, 'Dataflow').find(
    (candidate) => candidate.attributes.id?.toLowerCase() === datasetCode.toLowerCase(),
  );
  if (!dataflow) throw new Error(`SDMX dataflow response omitted dataset "${datasetCode}"`);

  const lastUpdated = annotationValue(dataflow, 'UPDATE_DATA', 'AnnotationTitle');
  const metadataUrl = annotationValue(dataflow, 'ESMS_HTML', 'AnnotationURL');
  const replacedBy = extractReplacementDataset(dataflowDescription(dataflow));
  return {
    ...(lastUpdated && { lastUpdated }),
    ...(metadataUrl && { metadataUrl }),
    ...(replacedBy && { replacedBy }),
  };
}

/** Prefer the localized explanatory label when both annotations point to one file. */
function dataflowNotes(dataflow: XmlNode): DatasetNote[] | undefined {
  const annotations = children(dataflow, 'Annotations').flatMap((box) =>
    children(box, 'Annotation'),
  );
  const notes: DatasetNote[] = [];
  const seenUrls = new Set<string>();
  for (const type of ['DISSEMINATION_EXPLANATORY_LINK', 'FOOTNOTE']) {
    for (const annotation of annotations) {
      if (nodeText(children(annotation, 'AnnotationType')[0]) !== type) continue;
      const url = nodeText(children(annotation, 'AnnotationURL')[0]);
      if (!url || seenUrls.has(url) || !isHttpUrl(url)) continue;
      const rawLabel = nodeText(
        type === 'FOOTNOTE'
          ? children(annotation, 'AnnotationTitle')[0]
          : children(annotation, 'AnnotationText').find(isEnglish),
      );
      if (!rawLabel) continue;
      const label = collapseWhitespace(decodeHtmlEntities(rawLabel));
      if (!label) continue;
      seenUrls.add(url);
      notes.push({ label, url });
    }
  }
  return notes.length > 0 ? notes : undefined;
}

function normalizeDimensionCode(code: string): string {
  return code.toUpperCase() === 'TIME_PERIOD' ? 'time' : code;
}

function annotationValue(dataflow: XmlNode, type: string, field: string): string | undefined {
  const annotation = descendants(dataflow, 'Annotation').find(
    (candidate) => nodeText(children(candidate, 'AnnotationType')[0]) === type,
  );
  return nodeText(annotation ? children(annotation, field)[0] : undefined);
}

/** Read the DOI from the XML fragment encoded as SDMX annotation title text. */
function dataflowDoi(dataflow: XmlNode): string | undefined {
  const title = annotationValue(dataflow, 'DISSEMINATION_DOI_XML', 'AnnotationTitle');
  if (!title) return undefined;
  let identifier: XmlNode;
  try {
    identifier = parseXml(title);
  } catch {
    // Malformed optional annotation text does not invalidate the outer dataflow.
    return undefined;
  }
  const notation = firstDescendant(identifier, 'notation');
  const doi = notation?.text.trim();
  if (doi && notation?.children.length === 0 && /^10\.\d{4,}(?:\.\d+)*\/[\w.();/:-]+$/i.test(doi)) {
    return doi;
  }
  return undefined;
}

function parseGeoLevel(value: string | undefined): GeoLevel | undefined {
  return (
    {
      '0': 'country',
      '1': 'nuts1',
      '2': 'nuts2',
      '3': 'nuts3',
      AGG: 'aggregate',
    } as const
  )[value ?? ''];
}

function parseCodelists(root: XmlNode): Map<string, Map<string, SdmxCodeDefinition>> {
  const codelists = new Map<string, Map<string, SdmxCodeDefinition>>();
  for (const codelist of descendants(root, 'Codelist')) {
    const id = codelist.attributes.id;
    if (!id) continue;
    const values = new Map<string, SdmxCodeDefinition>();
    for (const code of children(codelist, 'Code')) {
      const value = code.attributes.id;
      if (!value) continue;
      const level = annotationValue(code, 'LEVEL', 'AnnotationTitle');
      values.set(value, {
        label: localizedName(code) ?? value,
        ...(level && { level }),
      });
    }
    codelists.set(id, values);
  }
  return codelists;
}

function parseConceptLabels(root: XmlNode): Map<string, string> {
  const concepts = new Map<string, string>();
  for (const concept of descendants(root, 'Concept')) {
    const id = concept.attributes.id;
    if (id) concepts.set(id, localizedName(concept) ?? id);
  }
  return concepts;
}

function parseDimensions(root: XmlNode, conceptLabels: Map<string, string>): DimensionDefinition[] {
  const dimensionList = firstDescendant(root, 'DimensionList');
  if (!dimensionList) throw new Error('SDMX structure omitted the dimension list');

  return dimensionList.children
    .filter(({ name }) => name === 'Dimension' || name === 'TimeDimension')
    .map((dimension, index) => {
      const rawCode = dimension.attributes.id;
      if (!rawCode) throw new Error('SDMX dimension omitted its id');
      const code = normalizeDimensionCode(rawCode);
      const conceptIdentity = children(dimension, 'ConceptIdentity')[0];
      const conceptId = conceptIdentity
        ? firstDescendant(conceptIdentity, 'Ref')?.attributes.id
        : undefined;
      const enumeration = firstDescendant(dimension, 'Enumeration');
      const codelistId = enumeration
        ? firstDescendant(enumeration, 'Ref')?.attributes.id
        : undefined;
      return {
        code,
        ...(codelistId && { codelistId }),
        isTime: dimension.name === 'TimeDimension',
        label: (conceptId && conceptLabels.get(conceptId)) ?? conceptLabels.get(rawCode) ?? code,
        position: Number.parseInt(dimension.attributes.position ?? '', 10) || index + 1,
      };
    })
    .sort((left, right) => left.position - right.position);
}

function parseConstraintValues(root: XmlNode): Map<string, string[]> {
  const valuesByDimension = new Map<string, string[]>();
  for (const region of descendants(root, 'CubeRegion')) {
    if (region.attributes.include?.toLowerCase() === 'false') continue;
    for (const keyValue of children(region, 'KeyValue')) {
      const rawCode = keyValue.attributes.id;
      if (!rawCode) continue;
      const dimensionCode = normalizeDimensionCode(rawCode);
      const values = valuesByDimension.get(dimensionCode) ?? [];
      const seen = new Set(values);
      for (const value of children(keyValue, 'Value')) {
        const code = nodeText(value);
        if (code && !seen.has(code)) {
          values.push(code);
          seen.add(code);
        }
      }
      valuesByDimension.set(dimensionCode, values);
    }
  }
  return valuesByDimension;
}

/** Read only the named dataset's constraint. A different flow cannot disprove a filter. */
export function parseSdmxConstraint(xml: string, datasetCode: string): Map<string, string[]> {
  const constraint = descendants(parseXml(xml), 'ContentConstraint').find(
    (node) => node.attributes.id?.toLowerCase() === datasetCode.toLowerCase(),
  );
  if (!constraint) throw new Error(`SDMX content constraint omitted dataset "${datasetCode}"`);
  return parseConstraintValues(constraint);
}

/** One dataflow from an SDMX 2.1 dataflow list (`dataflow/{agency}`). */
export interface SdmxDataflowSummary {
  /** `ESMS_HTML` annotation: the dataflow's metadata page, which names its collection. */
  esmsUrl?: string;
  id: string;
  /** English name, whitespace collapsed. Falls back to the id. */
  label: string;
  /** `UPDATE_DATA` annotation, verbatim (e.g. `2026-09-15T11:00:00+0200`). */
  lastUpdated?: string;
}

/**
 * The dataflows an SDMX 2.1 dataflow list describes, with the annotations a
 * catalogue entry needs. The list requested with no `detail` carries every
 * dataflow's names and annotations — 23 KB for the Comext host's 11 — where the
 * `allstubs` form carries names only.
 */
export function parseSdmxDataflowList(xml: string): SdmxDataflowSummary[] {
  return descendants(parseXml(xml), 'Dataflow').flatMap((dataflow) => {
    const id = dataflow.attributes.id;
    if (!id) return [];
    const lastUpdated = annotationValue(dataflow, 'UPDATE_DATA', 'AnnotationTitle');
    const esmsUrl = annotationValue(dataflow, 'ESMS_HTML', 'AnnotationURL');
    return [
      {
        id,
        label: (localizedName(dataflow) ?? id).replace(/\s+/g, ' '),
        ...(lastUpdated && { lastUpdated }),
        ...(esmsUrl && { esmsUrl }),
      },
    ];
  });
}

/**
 * The key dimensions of an SDMX 2.1 structure definition (`datastructure/{agency}/{id}`),
 * in the order the positional series key places them, time excluded.
 *
 * Order comes from each dimension's `position` attribute, not document order. The
 * structure definition runs to a few KB whatever the dataset's size, so reading the
 * order here never trips the extraction limit an observation request can hit.
 */
export function parseSdmxDimensionOrder(dataStructureXml: string): string[] {
  return parseDimensions(parseXml(dataStructureXml), new Map())
    .filter(({ isTime }) => !isTime)
    .map(({ code }) => code);
}

/** Combine one dataflow's referencepartial descendants with its dataset content constraint. */
export function parseSdmxDatasetMetadata(
  dataflowXml: string,
  constraint: string | Map<string, string[]>,
  datasetCode: string,
): SdmxDatasetMetadata {
  const dataflowRoot = parseXml(dataflowXml);
  const dataflow = descendants(dataflowRoot, 'Dataflow').find(
    (candidate) => candidate.attributes.id?.toLowerCase() === datasetCode.toLowerCase(),
  );
  if (!dataflow) throw new Error(`SDMX dataflow response omitted dataset "${datasetCode}"`);

  const codelists = parseCodelists(dataflowRoot);
  const conceptLabels = parseConceptLabels(dataflowRoot);
  const dimensions = parseDimensions(dataflowRoot, conceptLabels);
  const constraintValues =
    typeof constraint === 'string' ? parseConstraintValues(parseXml(constraint)) : constraint;
  const geoLevelsByCode: Record<string, GeoLevel> = {};
  const valuesByDimension: Record<string, DimensionValue[]> = {};
  const measuredDimensions = new Set<string>();

  for (const dimension of dimensions) {
    const codeDefinitions = dimension.codelistId ? codelists.get(dimension.codelistId) : undefined;
    const constrainedCodes = constraintValues.get(dimension.code);
    if (constrainedCodes !== undefined || codeDefinitions !== undefined) {
      measuredDimensions.add(dimension.code);
    }
    const codes = constrainedCodes ?? [...(codeDefinitions?.keys() ?? [])];
    const isGeo = dimension.code === 'geo';
    valuesByDimension[dimension.code] = codes.map((code) => {
      const def = codeDefinitions?.get(code);
      const level = isGeo ? undefined : def?.level;
      return {
        code,
        label: def?.label ?? code,
        ...(level && { level }),
      };
    });
    if (isGeo) {
      for (const code of codes) {
        const level = parseGeoLevel(codeDefinitions?.get(code)?.level);
        if (level) geoLevelsByCode[code] = level;
      }
    }
  }

  const observationCount = Number.parseInt(
    annotationValue(dataflow, 'OBS_COUNT', 'AnnotationTitle') ?? '',
    10,
  );
  const start = annotationValue(dataflow, 'OBS_PERIOD_OVERALL_OLDEST', 'AnnotationTitle');
  const end = annotationValue(dataflow, 'OBS_PERIOD_OVERALL_LATEST', 'AnnotationTitle');
  const lastUpdated = annotationValue(dataflow, 'UPDATE_DATA', 'AnnotationTitle');
  const metadataUrl = annotationValue(dataflow, 'ESMS_HTML', 'AnnotationURL');
  const doi = dataflowDoi(dataflow);
  const description = dataflowDescription(dataflow);
  const notes = dataflowNotes(dataflow);

  return {
    geoLevelsByCode,
    meta: {
      code: datasetCode,
      ...(description && { description }),
      label: localizedName(dataflow) ?? datasetCode,
      dimensions: dimensions.map(({ code, label }) => {
        const values = valuesByDimension[code] ?? [];
        return {
          code,
          label,
          ...(measuredDimensions.has(code) && {
            valuesCount: values.length,
            sampleValues: values.slice(0, 10),
          }),
        };
      }),
      timeRange: { ...(start && { start }), ...(end && { end }) },
      ...(!Number.isNaN(observationCount) && { obsCount: observationCount }),
      ...(lastUpdated && { lastUpdated }),
      ...(metadataUrl && { metadataUrl }),
      ...(doi && { doi }),
      ...(notes && { notes }),
    },
    valuesByDimension,
  };
}
