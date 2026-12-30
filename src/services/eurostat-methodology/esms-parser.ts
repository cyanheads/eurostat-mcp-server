/**
 * @fileoverview Linear-time O(n) parser for Eurostat ESMS, SIMS, ESMS-IP2, and ESQRS HTML pages.
 * @module services/eurostat-methodology/esms-parser
 */

import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { decodeXmlEntities } from '@/services/xml-entities.js';
import type {
  MethodologyAnnex,
  MethodologyOutlineEntry,
  MethodologySection,
  ParsedMethodologyDocument,
  RelatedMethodologyDocument,
} from './types.js';

/** Valid Eurostat metadata document slug (lowercase ASCII alphanumerics, underscore, hyphen). */
const DOCUMENT_SLUG_RE = /^[a-z0-9_-]+$/;

/** Maximum span accepted for `colspan` / `rowspan` so malformed tables stay bounded. */
const MAX_TABLE_SPAN = 100;

/** Bounded single-pass entity matcher (disjoint prefixes, max length 31, zero backtracking). */
const HTML_ENTITY_RE = /&(#x[\da-f]{1,7}|#\d{1,8}|[a-z][a-z0-9]{1,31});/gi;

/** Common HTML named entities beyond XML's five predefined ones, keyed via Map for prototype safety. */
const HTML_NAMED_ENTITIES: ReadonlyMap<string, string> = new Map<string, string>([
  ['nbsp', ' '],
  ['ensp', ' '],
  ['emsp', ' '],
  ['thinsp', ' '],
  ['shy', ''],
  ['ndash', '\u2013'],
  ['mdash', '\u2014'],
  ['lsquo', '\u2018'],
  ['rsquo', '\u2019'],
  ['ldquo', '\u201c'],
  ['rdquo', '\u201d'],
  ['laquo', '\u00ab'],
  ['raquo', '\u00bb'],
  ['bull', '\u2022'],
  ['hellip', '\u2026'],
  ['euro', '\u20ac'],
  ['pound', '\u00a3'],
  ['yen', '\u00a5'],
  ['cent', '\u00a2'],
  ['copy', '\u00a9'],
  ['reg', '\u00ae'],
  ['trade', '\u2122'],
  ['deg', '\u00b0'],
  ['plusmn', '\u00b1'],
  ['minus', '\u2212'],
  ['times', '\u00d7'],
  ['divide', '\u00f7'],
  ['le', '\u2264'],
  ['ge', '\u2265'],
  ['ne', '\u2260'],
  ['asymp', '\u2248'],
  ['sect', '\u00a7'],
  ['para', '\u00b6'],
  ['middot', '\u00b7'],
  ['micro', '\u00b5'],
  ['frac12', '\u00bd'],
  ['frac14', '\u00bc'],
  ['frac34', '\u00be'],
  ['sup1', '\u00b9'],
  ['sup2', '\u00b2'],
  ['sup3', '\u00b3'],
  ['aacute', '\u00e1'],
  ['agrave', '\u00e0'],
  ['acirc', '\u00e2'],
  ['auml', '\u00e4'],
  ['atilde', '\u00e3'],
  ['aring', '\u00e5'],
  ['aelig', '\u00e6'],
  ['ccedil', '\u00e7'],
  ['eacute', '\u00e9'],
  ['egrave', '\u00e8'],
  ['ecirc', '\u00ea'],
  ['euml', '\u00eb'],
  ['iacute', '\u00ed'],
  ['igrave', '\u00ec'],
  ['icirc', '\u00ee'],
  ['iuml', '\u00ef'],
  ['ntilde', '\u00f1'],
  ['oacute', '\u00f3'],
  ['ograve', '\u00f2'],
  ['ocirc', '\u00f4'],
  ['ouml', '\u00f6'],
  ['otilde', '\u00f5'],
  ['oslash', '\u00f8'],
  ['oelig', '\u0153'],
  ['uacute', '\u00fa'],
  ['ugrave', '\u00f9'],
  ['ucirc', '\u00fb'],
  ['uuml', '\u00fc'],
  ['szlig', '\u00df'],
  ['yacute', '\u00fd'],
  ['yuml', '\u00ff'],
  ['Aacute', '\u00c1'],
  ['Agrave', '\u00c0'],
  ['Acirc', '\u00c2'],
  ['Auml', '\u00c4'],
  ['Atilde', '\u00c3'],
  ['Aring', '\u00c5'],
  ['AElig', '\u00c6'],
  ['Ccedil', '\u00c7'],
  ['Eacute', '\u00c9'],
  ['Egrave', '\u00c8'],
  ['Ecirc', '\u00ca'],
  ['Euml', '\u00cb'],
  ['Iacute', '\u00cd'],
  ['Igrave', '\u00cc'],
  ['Icirc', '\u00ce'],
  ['Iuml', '\u00cf'],
  ['Ntilde', '\u00d1'],
  ['Oacute', '\u00d3'],
  ['Ograve', '\u00d2'],
  ['Ocirc', '\u00d4'],
  ['Ouml', '\u00d6'],
  ['Otilde', '\u00d5'],
  ['Oslash', '\u00d8'],
  ['OElig', '\u0152'],
  ['Uacute', '\u00da'],
  ['Ugrave', '\u00d9'],
  ['Ucirc', '\u00db'],
  ['Uuml', '\u00dc'],
]);

/** Elements whose entire inner text is skipped when scanning HTML. */
const RAW_SKIP_TAGS: ReadonlySet<string> = new Set(['script', 'style', 'svg']);

/** Void HTML elements that carry no closing tag. */
const VOID_TAGS: ReadonlySet<string> = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** Lowercase ASCII letters only so UTF-16 indices stay 1:1 with `text`. */
function toAsciiLowerCase(text: string): string {
  return text.replace(/[A-Z]+/g, (run) => run.toLowerCase());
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

function isHorizontalSpace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x00a0 ||
    code === 0x202f
  );
}

/**
 * Decode XML predefined entities, numeric character references (blocking U+0000, lone
 * surrogates, and out-of-range code points), and common HTML named entities in one pass.
 */
export function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(HTML_ENTITY_RE, (entity, token: string) => {
    if (token[0] === '#') return decodeXmlEntities(entity);
    const exact = HTML_NAMED_ENTITIES.get(token);
    if (exact !== undefined) return exact;
    const lowered = HTML_NAMED_ENTITIES.get(token.toLowerCase());
    if (lowered !== undefined) return lowered;
    return decodeXmlEntities(entity);
  });
}

/** Single-pass O(n) inline whitespace collapse: normalizes NBSP/NNBSP/newlines/runs to single ASCII spaces. */
function collapseInlineWhitespace(text: string): string {
  const parts: string[] = [];
  let hasOutput = false;
  let pendingSpace = false;
  const len = text.length;

  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === 0xfeff) continue;
    if (code === 0x0a || code === 0x0d || isHorizontalSpace(code)) {
      if (hasOutput) pendingSpace = true;
      continue;
    }
    const start = i;
    while (i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next === 0x0a || next === 0x0d || next === 0xfeff || isHorizontalSpace(next)) break;
      i++;
    }
    if (hasOutput && pendingSpace) parts.push(' ');
    parts.push(text.slice(start, i + 1));
    hasOutput = true;
    pendingSpace = false;
  }

  return parts.join('');
}

/**
 * Single-pass O(n) block Markdown whitespace normalizer:
 * - maps NBSP/NNBSP/tabs to spaces and drops U+FEFF
 * - preserves leading two-space indentation on nested list items
 * - trims trailing spaces on every line and collapses horizontal space runs inside lines
 * - collapses 3+ consecutive newlines to `\n\n` and trims leading/trailing blank lines.
 */
function collapseMarkdownWhitespace(text: string): string {
  const len = text.length;
  const lines: string[] = [];
  let lineStart = 0;

  const pushLine = (rawStart: number, rawEnd: number): void => {
    // Count leading ASCII spaces (for nested list indentation) before scanning content.
    let i = rawStart;
    let leadingSpaces = 0;
    while (i < rawEnd) {
      const code = text.charCodeAt(i);
      if (code === 0xfeff) {
        i++;
        continue;
      }
      if (code === 0x20) {
        leadingSpaces++;
        i++;
        continue;
      }
      if (isHorizontalSpace(code)) {
        i++;
        continue;
      }
      break;
    }
    if (i >= rawEnd) {
      lines.push('');
      return;
    }

    // Preserve indentation only for list item lines (`- ` or `1. `).
    let indent = '';
    if (leadingSpaces >= 2) {
      const first = text.charCodeAt(i);
      if (first === 0x2d && i + 1 < rawEnd && text.charCodeAt(i + 1) === 0x20) {
        indent = ' '.repeat(leadingSpaces);
      } else if (first >= 0x30 && first <= 0x39) {
        let d = i + 1;
        while (d < rawEnd && text.charCodeAt(d) >= 0x30 && text.charCodeAt(d) <= 0x39) d++;
        if (d + 1 < rawEnd && text.charCodeAt(d) === 0x2e && text.charCodeAt(d + 1) === 0x20) {
          indent = ' '.repeat(leadingSpaces);
        }
      }
    }

    const parts: string[] = indent ? [indent] : [];
    let hasContent = false;
    let pendingSpace = false;
    while (i < rawEnd) {
      const code = text.charCodeAt(i);
      if (code === 0xfeff) {
        i++;
        continue;
      }
      if (isHorizontalSpace(code)) {
        if (hasContent) pendingSpace = true;
        i++;
        continue;
      }
      // Scan a whole clean run (non-space tokens separated by at most one ASCII 0x20 space).
      const runStart = i;
      let runEnd = i + 1;
      i++;
      while (i < rawEnd) {
        const ch = text.charCodeAt(i);
        if (ch === 0xfeff) break;
        if (ch === 0x20) {
          if (i + 1 < rawEnd) {
            const next = text.charCodeAt(i + 1);
            if (next !== 0xfeff && !isHorizontalSpace(next)) {
              i += 2;
              runEnd = i;
              continue;
            }
          }
          break;
        }
        if (isHorizontalSpace(ch)) break;
        i++;
        runEnd = i;
      }
      if (hasContent && pendingSpace) parts.push(' ');
      parts.push(text.slice(runStart, runEnd));
      hasContent = true;
      pendingSpace = false;
    }
    lines.push(parts.join(''));
  };

  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x0a || code === 0x0d) {
      pushLine(lineStart, i);
      if (code === 0x0d && i + 1 < len && text.charCodeAt(i + 1) === 0x0a) i++;
      lineStart = i + 1;
    }
  }
  pushLine(lineStart, len);

  // Strip leading/trailing empty lines and collapse runs of 2+ empty lines to one.
  let firstNonEmpty = 0;
  while (firstNonEmpty < lines.length && lines[firstNonEmpty] === '') firstNonEmpty++;
  let lastNonEmpty = lines.length - 1;
  while (lastNonEmpty >= firstNonEmpty && lines[lastNonEmpty] === '') lastNonEmpty--;
  if (firstNonEmpty > lastNonEmpty) return '';

  const out: string[] = [];
  let blankRun = 0;
  for (let i = firstNonEmpty; i <= lastNonEmpty; i++) {
    const line = lines[i] ?? '';
    if (line === '') {
      blankRun++;
      if (blankRun <= 1) out.push('');
    } else {
      blankRun = 0;
      out.push(line);
    }
  }
  return out.join('\n');
}

/** Single-pass attribute parser returning a Map of lowercased attribute name → decoded value. */
function parseAttributes(source: string, start: number, end: number): Map<string, string> {
  const attrs = new Map<string, string>();
  let i = start;
  while (i < end) {
    while (i < end && (isAsciiWhitespace(source.charCodeAt(i)) || source.charCodeAt(i) === 0x2f)) {
      i++;
    }
    if (i >= end) break;

    const nameStart = i;
    while (
      i < end &&
      !isAsciiWhitespace(source.charCodeAt(i)) &&
      source.charCodeAt(i) !== 0x3d &&
      source.charCodeAt(i) !== 0x2f
    ) {
      i++;
    }
    const name = source.slice(nameStart, i).toLowerCase();

    while (i < end && isAsciiWhitespace(source.charCodeAt(i))) i++;
    if (i >= end || source.charCodeAt(i) !== 0x3d) {
      if (name) attrs.set(name, '');
      continue;
    }
    i++;
    while (i < end && isAsciiWhitespace(source.charCodeAt(i))) i++;
    if (i >= end) break;

    let rawValue: string;
    const quote = source.charCodeAt(i);
    if (quote === 0x22 || quote === 0x27) {
      i++;
      const valueStart = i;
      const close = source.indexOf(quote === 0x22 ? '"' : "'", i);
      if (close === -1 || close >= end) {
        rawValue = source.slice(valueStart, end);
        i = end;
      } else {
        rawValue = source.slice(valueStart, close);
        i = close + 1;
      }
    } else {
      const valueStart = i;
      while (i < end && !isAsciiWhitespace(source.charCodeAt(i))) i++;
      rawValue = source.slice(valueStart, i);
    }

    if (name) attrs.set(name, decodeHtmlEntities(rawValue));
  }
  return attrs;
}

/** True when an HTML `class` attribute contains the exact whitespace-separated token `target`. */
function hasClassToken(classAttr: string | undefined, target: string): boolean {
  if (!classAttr) return false;
  let i = 0;
  const len = classAttr.length;
  while (i < len) {
    while (i < len && isAsciiWhitespace(classAttr.charCodeAt(i))) i++;
    const start = i;
    while (i < len && !isAsciiWhitespace(classAttr.charCodeAt(i))) i++;
    if (i > start && classAttr.slice(start, i).toLowerCase() === target) return true;
  }
  return false;
}

interface HtmlToken {
  attrEnd: number;
  attrStart: number;
  end: number;
  kind: 'close' | 'open' | 'text';
  selfClosing: boolean;
  start: number;
  tag: string;
}

/**
 * Strictly linear-time O(n), zero-allocation HTML tokenizer.
 *
 * Reuses one mutable token struct across callbacks (`stop()` halts scanning early),
 * passes attribute index bounds rather than slicing, and strips comments plus
 * `<script>`, `<style>`, and `<svg>` blocks using monotonic end-position hints.
 */
function scanHtml(
  html: string,
  lower: string,
  onToken: (token: Readonly<HtmlToken>, stop: () => void) => void,
): void {
  const len = html.length;
  let i = 0;
  let stopped = false;
  let commentEndHint = -2;
  let noDoubleQuote = false;
  let noSingleQuote = false;
  const rawCloseHints = new Map<string, number>();

  const stop = (): void => {
    stopped = true;
  };

  const tok: HtmlToken = {
    kind: 'text',
    tag: '',
    attrStart: 0,
    attrEnd: 0,
    selfClosing: false,
    start: 0,
    end: 0,
  };

  const emitText = (start: number, end: number): boolean => {
    tok.kind = 'text';
    tok.tag = '';
    tok.attrStart = 0;
    tok.attrEnd = 0;
    tok.selfClosing = false;
    tok.start = start;
    tok.end = end;
    onToken(tok, stop);
    return !stopped;
  };

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      if (i < len) emitText(i, len);
      break;
    }
    if (lt > i && !emitText(i, lt)) break;

    // HTML comment `<!-- ... -->`
    if (html.startsWith('<!--', lt)) {
      if (commentEndHint !== -1 && commentEndHint < lt + 4) {
        commentEndHint = html.indexOf('-->', lt + 4);
      }
      if (commentEndHint !== -1) {
        i = commentEndHint + 3;
        continue;
      }
      if (!emitText(lt, lt + 4)) break;
      i = lt + 4;
      continue;
    }

    // DOCTYPE / declaration `<!...>`
    if (lt + 1 < len && html.charCodeAt(lt + 1) === 0x21) {
      const gt = html.indexOf('>', lt + 2);
      if (gt !== -1) {
        i = gt + 1;
        continue;
      }
      if (!emitText(lt, lt + 2)) break;
      i = lt + 2;
      continue;
    }

    const next = html.charCodeAt(lt + 1);
    const isClosing = next === 0x2f; // '/'
    const nameStart = isClosing ? lt + 2 : lt + 1;
    if (nameStart >= len || !isAsciiAlpha(html.charCodeAt(nameStart))) {
      if (!emitText(lt, lt + 1)) break;
      i = lt + 1;
      continue;
    }

    let j = nameStart + 1;
    while (j < len && isAsciiAlnum(html.charCodeAt(j))) j++;

    if (isClosing) {
      let k = j;
      while (k < len && isAsciiWhitespace(html.charCodeAt(k))) k++;
      if (k < len && html.charCodeAt(k) === 0x3e) {
        tok.kind = 'close';
        tok.tag = lower.slice(nameStart, j);
        tok.attrStart = 0;
        tok.attrEnd = 0;
        tok.selfClosing = false;
        tok.start = lt;
        tok.end = k + 1;
        onToken(tok, stop);
        if (stopped) break;
        i = k + 1;
        continue;
      }
      if (!emitText(lt, k)) break;
      i = k;
      continue;
    }

    if (j >= len) {
      emitText(lt, len);
      break;
    }
    const afterName = html.charCodeAt(j);
    if (afterName !== 0x3e && afterName !== 0x2f && !isAsciiWhitespace(afterName)) {
      if (!emitText(lt, j)) break;
      i = j;
      continue;
    }

    let k = j;
    let foundGt = -1;
    let hitLt = -1;
    let unclosedQuoteAt = -1;
    while (k < len) {
      const ch = html.charCodeAt(k);
      if (ch === 0x3e) {
        foundGt = k;
        break;
      }
      if (ch === 0x3c) {
        hitLt = k;
        break;
      }
      if (ch === 0x22 || ch === 0x27) {
        const missing = ch === 0x22 ? noDoubleQuote : noSingleQuote;
        if (missing) {
          unclosedQuoteAt = k;
          break;
        }
        const closeQuote = html.indexOf(ch === 0x22 ? '"' : "'", k + 1);
        if (closeQuote === -1) {
          if (ch === 0x22) noDoubleQuote = true;
          else noSingleQuote = true;
          unclosedQuoteAt = k;
          break;
        }
        k = closeQuote + 1;
        continue;
      }
      k++;
    }

    if (foundGt === -1) {
      const advanceTo = unclosedQuoteAt !== -1 ? unclosedQuoteAt + 1 : hitLt !== -1 ? hitLt : len;
      if (!emitText(lt, advanceTo)) break;
      i = advanceTo;
      continue;
    }

    const tag = lower.slice(nameStart, j);
    const attrEnd = foundGt > j && html.charCodeAt(foundGt - 1) === 0x2f ? foundGt - 1 : foundGt;
    const selfClosing = attrEnd < foundGt || VOID_TAGS.has(tag);

    if (RAW_SKIP_TAGS.has(tag)) {
      if (selfClosing) {
        i = foundGt + 1;
        continue;
      }
      const needle = `</${tag}`;
      let hint = rawCloseHints.get(tag) ?? -2;
      if (hint !== -1 && hint < foundGt + 1) {
        hint = lower.indexOf(needle, foundGt + 1);
        rawCloseHints.set(tag, hint);
      }
      if (hint === -1) {
        i = foundGt + 1;
        continue;
      }
      const closeGt = html.indexOf('>', hint + needle.length);
      i = closeGt === -1 ? len : closeGt + 1;
      continue;
    }

    tok.kind = 'open';
    tok.tag = tag;
    tok.attrStart = j;
    tok.attrEnd = attrEnd;
    tok.selfClosing = selfClosing;
    tok.start = lt;
    tok.end = foundGt + 1;
    onToken(tok, stop);
    if (stopped) break;
    i = foundGt + 1;
  }
}

/**
 * Validate a Eurostat metadata URL and return its normalized lowercase document slug,
 * or `undefined` if host, path, query, traversal, or slug checks fail.
 */
export function extractMetadataSlugFromUrl(
  rawUrl: string,
  allowedHosts: ReadonlySet<string>,
): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\t\0]/.test(trimmed)) return undefined;

  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
  const lowerBeforeHash = toAsciiLowerCase(beforeHash);
  if (
    lowerBeforeHash.includes('..') ||
    lowerBeforeHash.includes('\\') ||
    lowerBeforeHash.includes('%2e') ||
    lowerBeforeHash.includes('%2f') ||
    lowerBeforeHash.includes('%5c')
  ) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '') return undefined;
  if (!allowedHosts.has(parsed.hostname.toLowerCase())) return undefined;

  const prefixLower = '/eurostat/cache/metadata/en/';
  const prefixUpper = '/eurostat/cache/metadata/EN/';
  let filename: string;
  if (parsed.pathname.startsWith(prefixLower)) {
    filename = parsed.pathname.slice(prefixLower.length);
  } else if (parsed.pathname.startsWith(prefixUpper)) {
    filename = parsed.pathname.slice(prefixUpper.length);
  } else {
    return undefined;
  }

  if (filename.includes('/') || !filename.toLowerCase().endsWith('.htm')) return undefined;
  const slug = filename.slice(0, -4).toLowerCase();
  return DOCUMENT_SLUG_RE.test(slug) ? slug : undefined;
}

/** Resolve an `href` or `src` against `pageUrl`, keeping only `http:` / `https:` URLs. */
function resolveHttpUrl(rawHref: string | undefined, pageUrl: string): string | undefined {
  if (!rawHref) return undefined;
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('#') || /[\r\n\0]/.test(trimmed)) return undefined;
  try {
    const resolved = new URL(trimmed, pageUrl);
    return resolved.protocol === 'http:' || resolved.protocol === 'https:'
      ? resolved.href
      : undefined;
  } catch {
    return undefined;
  }
}

/** True when `url` holds no characters forbidden in a CommonMark §6.5 URI autolink. */
function isSafeAutolink(url: string): boolean {
  for (let i = 0; i < url.length; i++) {
    const ch = url.charCodeAt(i);
    if (ch <= 0x20 || ch === 0x7f || ch === 0x3c || ch === 0x3e) return false;
  }
  return true;
}

/** Format a Markdown link `[label](url)`, escaping brackets in label and guarding URL parens. */
function formatMarkdownLink(label: string, url: string): string {
  const escapedLabel = label.replace(/([\\[\]])/g, '\\$1');
  const dest = /[\s()<>]/.test(url) ? `<${url}>` : url;
  return `[${escapedLabel}](${dest})`;
}

/** Format an HTML anchor as a CommonMark `<url>` autolink when `label === url`, else `[label](url)`. */
function formatAnchorMarkdown(label: string, url: string): string {
  return label === url && isSafeAutolink(url) ? `<${url}>` : formatMarkdownLink(label, url);
}

/** Format a Markdown image `![alt](url)`, escaping brackets in alt and guarding URL parens. */
function formatMarkdownImage(alt: string, url: string): string {
  return `!${formatMarkdownLink(alt, url)}`;
}

/** Find the inner slice `(contentStart, contentEnd)` of the first `<div id="<targetId>">...</div>`. */
function findBalancedDivContent(
  html: string,
  lower: string,
  targetIdLower: string,
): { end: number; start: number } | undefined {
  let capturing = false;
  let depth = 0;
  let contentStart = -1;
  let contentEnd = -1;

  scanHtml(html, lower, (tok, stop) => {
    if (!capturing) {
      if (tok.kind === 'open' && tok.tag === 'div' && !tok.selfClosing) {
        const attrs = parseAttributes(html, tok.attrStart, tok.attrEnd);
        if (attrs.get('id')?.toLowerCase() === targetIdLower) {
          capturing = true;
          depth = 1;
          contentStart = tok.end;
        }
      }
      return;
    }
    if (tok.kind === 'open' && tok.tag === 'div' && !tok.selfClosing) {
      depth++;
    } else if (tok.kind === 'close' && tok.tag === 'div') {
      depth--;
      if (depth === 0) {
        contentEnd = tok.start;
        stop();
      }
    }
  });

  if (contentStart === -1) return undefined;
  return { start: contentStart, end: contentEnd === -1 ? html.length : contentEnd };
}

/** Extract header title, compiling agency, EU-parent link, and national metadata links in one linear scan. */
function extractPageHeader(
  headerHtml: string,
  headerLower: string,
  pageUrl: string,
  allowedHosts: ReadonlySet<string>,
): {
  compilingAgency?: string;
  euParent?: RelatedMethodologyDocument;
  nationalDocs: RelatedMethodologyDocument[];
  title?: string;
} {
  let inTitle = false;
  let inH1 = false;
  let inParagraph = false;
  let inHeading = false;
  let inNationalDiv = false;
  let nationalDepth = 0;
  let inNationalAnchor = false;
  let nationalHref: string | undefined;

  const titleParts: string[] = [];
  const h1Parts: string[] = [];
  const pParts: string[] = [];
  const anchorParts: string[] = [];

  let h1Text: string | undefined;
  let titleTagText: string | undefined;
  let compilingAgency: string | undefined;
  let euParent: RelatedMethodologyDocument | undefined;
  const nationalDocs: RelatedMethodologyDocument[] = [];

  scanHtml(headerHtml, headerLower, (tok) => {
    if (tok.kind === 'text') {
      const decoded = decodeHtmlEntities(headerHtml.slice(tok.start, tok.end));
      if (inH1) h1Parts.push(decoded);
      if (inTitle) titleParts.push(decoded);
      if (inParagraph) pParts.push(decoded);
      if (inNationalAnchor) anchorParts.push(decoded);
      return;
    }

    if (tok.kind === 'open') {
      if (tok.tag === 'h1' && h1Text === undefined) {
        inH1 = true;
        h1Parts.length = 0;
      } else if (tok.tag === 'title' && titleTagText === undefined) {
        inTitle = true;
        titleParts.length = 0;
      } else if (tok.tag === 'p' && compilingAgency === undefined) {
        inParagraph = true;
        inHeading =
          !h1Text &&
          hasClassToken(
            parseAttributes(headerHtml, tok.attrStart, tok.attrEnd).get('class'),
            'heading',
          );
        pParts.length = 0;
      } else if (tok.tag === 'button' && !euParent) {
        const attrs = parseAttributes(headerHtml, tok.attrStart, tok.attrEnd);
        if (attrs.get('id')?.toLowerCase() === 'toeuropeanfile') {
          const onclick = attrs.get('onclick') ?? '';
          const callIdx = toAsciiLowerCase(onclick).indexOf('gotoeuropeanfile(');
          if (callIdx !== -1) {
            const openParen = callIdx + 'gotoeuropeanfile('.length;
            let q = openParen;
            while (q < onclick.length && isAsciiWhitespace(onclick.charCodeAt(q))) q++;
            const quote = onclick[q];
            if (quote === "'" || quote === '"') {
              const close = onclick.indexOf(quote, q + 1);
              if (close !== -1) {
                const resolved = resolveHttpUrl(onclick.slice(q + 1, close), pageUrl);
                const slug = resolved
                  ? extractMetadataSlugFromUrl(resolved, allowedHosts)
                  : undefined;
                if (slug) {
                  euParent = { document: slug, title: 'European metadata (Eurostat)' };
                }
              }
            }
          }
        }
      } else if (tok.tag === 'div' && !tok.selfClosing) {
        if (inNationalDiv) {
          nationalDepth++;
        } else {
          const attrs = parseAttributes(headerHtml, tok.attrStart, tok.attrEnd);
          if (attrs.get('id')?.toLowerCase() === 'nationalmetadatalistdisseminated') {
            inNationalDiv = true;
            nationalDepth = 1;
          }
        }
      } else if (tok.tag === 'a' && inNationalDiv) {
        const attrs = parseAttributes(headerHtml, tok.attrStart, tok.attrEnd);
        nationalHref = resolveHttpUrl(attrs.get('href'), pageUrl);
        inNationalAnchor = true;
        anchorParts.length = 0;
      }
      return;
    }

    // Closing tag
    if (tok.tag === 'h1' && inH1) {
      inH1 = false;
      const text = collapseInlineWhitespace(h1Parts.join(''));
      if (text) h1Text = text;
    } else if (tok.tag === 'title' && inTitle) {
      inTitle = false;
      const text = collapseInlineWhitespace(titleParts.join(''));
      if (text) titleTagText = text;
    } else if (tok.tag === 'p' && inParagraph) {
      inParagraph = false;
      const text = collapseInlineWhitespace(pParts.join(''));
      if (toAsciiLowerCase(text).startsWith('compiling agency:')) {
        const agency = text.slice('compiling agency:'.length).trim();
        if (agency) compilingAgency = agency;
      } else if (inHeading && text) {
        h1Text = text;
      }
    } else if (tok.tag === 'a' && inNationalAnchor) {
      inNationalAnchor = false;
      const slug = nationalHref
        ? extractMetadataSlugFromUrl(nationalHref, allowedHosts)
        : undefined;
      const label = collapseInlineWhitespace(anchorParts.join(''));
      if (slug) {
        nationalDocs.push({
          document: slug,
          title: `${label || slug} (national metadata)`,
        });
      }
      nationalHref = undefined;
    } else if (tok.tag === 'div' && inNationalDiv) {
      nationalDepth--;
      if (nationalDepth === 0) {
        inNationalDiv = false;
        inNationalAnchor = false;
      }
    }
  });

  const title = h1Text ?? titleTagText;
  return {
    ...(title && { title }),
    ...(compilingAgency && { compilingAgency }),
    ...(euParent && { euParent }),
    nationalDocs,
  };
}

/** Parse leading Eurostat dotted section number (`"15.1. Comparability"` → `{ number: "15.1", title: "Comparability" }`). */
function splitSectionHeading(rawHeading: string): { number: string; title: string } {
  const clean = collapseInlineWhitespace(rawHeading);
  let i = 0;
  const len = clean.length;
  if (len === 0 || clean.charCodeAt(0) < 0x30 || clean.charCodeAt(0) > 0x39) {
    return { number: '', title: clean };
  }
  while (i < len) {
    const ch = clean.charCodeAt(i);
    if ((ch >= 0x30 && ch <= 0x39) || ch === 0x2e) i++;
    else break;
  }
  let numEnd = i;
  while (numEnd > 0 && clean.charCodeAt(numEnd - 1) === 0x2e) numEnd--;
  const number = clean.slice(0, numEnd);
  if (!number || number.includes('..') || (i < len && !isAsciiWhitespace(clean.charCodeAt(i)))) {
    return { number: '', title: clean };
  }
  const title = clean.slice(i).trim();
  return { number, title: title || clean };
}

/** Extract links from a tail panel (`relatedmdDisseminated`, `annexDisseminated`, `footnoteDisseminated`). */
function extractPanelLinks(
  panelHtml: string,
  panelLower: string,
  pageUrl: string,
): Array<{ label: string; titleAttr?: string; url: string }> {
  const links: Array<{ label: string; titleAttr?: string; url: string }> = [];
  let inAnchor = false;
  let currentUrl: string | undefined;
  let currentTitleAttr: string | undefined;
  const parts: string[] = [];

  scanHtml(panelHtml, panelLower, (tok) => {
    if (tok.kind === 'text') {
      if (inAnchor) parts.push(decodeHtmlEntities(panelHtml.slice(tok.start, tok.end)));
      return;
    }
    if (tok.kind === 'open' && tok.tag === 'a') {
      const attrs = parseAttributes(panelHtml, tok.attrStart, tok.attrEnd);
      currentUrl = resolveHttpUrl(attrs.get('href'), pageUrl);
      currentTitleAttr = attrs.get('title')?.trim() || undefined;
      inAnchor = true;
      parts.length = 0;
    } else if (tok.kind === 'close' && tok.tag === 'a' && inAnchor) {
      inAnchor = false;
      if (currentUrl) {
        const label = collapseInlineWhitespace(parts.join(''));
        links.push({
          url: currentUrl,
          label: label || currentTitleAttr || currentUrl,
          ...(currentTitleAttr && { titleAttr: currentTitleAttr }),
        });
      }
      currentUrl = undefined;
      currentTitleAttr = undefined;
    }
  });

  return links;
}

interface RawTableCell {
  colspan: number;
  rowspan: number;
  text: string;
}

function parseSpanAttr(value: string | undefined): number {
  if (!value) return 1;
  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(parsed, MAX_TABLE_SPAN);
}

/** Escape pipe characters inside GFM table cells and collapse to a single line. */
function formatTableCellText(raw: string): string {
  return collapseInlineWhitespace(raw).replaceAll('|', '\\|');
}

/** Convert collected HTML table rows (handling `colspan`, `rowspan`, and 1×1 wrapper unwrapping) to GFM. */
function renderTableToMarkdown(rows: readonly RawTableCell[][]): string {
  if (rows.length === 0) return '';

  const grid: string[][] = [];
  // Track cells occupied by earlier rowspans: rowIndex → Set<colIndex>
  const occupied = new Map<number, Set<number>>();

  for (let r = 0; r < rows.length; r++) {
    const rawRow = rows[r] ?? [];
    const rowCells: string[] = [];
    const rowOcc = occupied.get(r);
    let col = 0;

    for (const cell of rawRow) {
      while (rowOcc?.has(col)) {
        rowCells[col] = '';
        col++;
      }
      rowCells[col] = cell.text;
      for (let dc = 1; dc < cell.colspan; dc++) {
        rowCells[col + dc] = '';
      }
      if (cell.rowspan > 1) {
        for (let dr = 1; dr < cell.rowspan; dr++) {
          let future = occupied.get(r + dr);
          if (!future) {
            future = new Set<number>();
            occupied.set(r + dr, future);
          }
          for (let dc = 0; dc < cell.colspan; dc++) {
            future.add(col + dc);
          }
        }
      }
      col += cell.colspan;
    }

    while (rowOcc?.has(col)) {
      rowCells[col] = '';
      col++;
    }
    if (rowCells.some((c) => c !== '')) {
      grid.push(rowCells);
    }
    occupied.delete(r);
  }

  if (grid.length === 0) return '';

  let maxCols = 0;
  for (const row of grid) {
    if (row.length > maxCols) maxCols = row.length;
  }
  if (maxCols === 0) return '';

  // Unwrap 1×1 layout/image-wrapper tables instead of emitting a single-cell pipe table.
  if (grid.length === 1 && maxCols === 1) {
    return (grid[0]?.[0] ?? '').replaceAll('\\|', '|');
  }

  const normalized = grid.map((row) => {
    const padded: string[] = [];
    for (let c = 0; c < maxCols; c++) padded.push(row[c] ?? '');
    return padded;
  });

  const header = normalized[0] ?? [];
  const separator = header.map(() => '---');
  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${separator.join(' | ')} |`,
    ...normalized.slice(1).map((row) => `| ${row.join(' | ')} |`),
  ];
  return lines.join('\n');
}

/** Normalize an HTML text node: decode entities and fold source line breaks into ASCII spaces. */
function decodeHtmlTextNode(rawText: string): string {
  const decoded = decodeHtmlEntities(rawText);
  if (!decoded.includes('\n') && !decoded.includes('\r')) return decoded;
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < decoded.length; i++) {
    const code = decoded.charCodeAt(i);
    if (code === 0x0a || code === 0x0d) {
      if (i > start) parts.push(decoded.slice(start, i));
      parts.push(' ');
      if (code === 0x0d && decoded.charCodeAt(i + 1) === 0x0a) i++;
      start = i + 1;
    }
  }
  if (start < decoded.length) parts.push(decoded.slice(start));
  return parts.join('');
}

/**
 * Convert a single concept section's HTML body to Markdown in linear O(n) time,
 * also collecting any inline `<p class="annexesHead">` annex links.
 */
function renderSectionBody(
  bodyHtml: string,
  bodyLower: string,
  pageUrl: string,
  inlineAnnexes: MethodologyAnnex[],
): string {
  const out: string[] = [];
  const listStack: Array<{ inItem: boolean; index: number; kind: 'ol' | 'ul' }> = [];

  let activeAnchor:
    | { chunks: string[]; href: string | undefined; titleAttr: string | undefined }
    | undefined;
  let inAnnexesParagraph = false;

  // Table state (only top-level tables render as GFM pipe tables; nested tables flatten into cell text).
  let tableDepth = 0;
  let tableRows: RawTableCell[][] = [];
  let currentRow: RawTableCell[] | undefined;
  let currentCell: { chunks: string[]; colspan: number; rowspan: number } | undefined;

  const emitRaw = (chunk: string): void => {
    if (!chunk) return;
    if (activeAnchor) activeAnchor.chunks.push(chunk);
    else if (currentCell) currentCell.chunks.push(chunk);
    else out.push(chunk);
  };

  const flushAnchor = (complete: boolean): void => {
    if (!activeAnchor) return;
    const { chunks, href, titleAttr } = activeAnchor;
    activeAnchor = undefined;
    const raw = chunks.join('');
    const label = collapseInlineWhitespace(raw);
    if (complete && href && inAnnexesParagraph && (label || titleAttr)) {
      inlineAnnexes.push({ title: label || titleAttr || href, url: href });
    }
    if (!complete || !href) {
      emitRaw(raw);
      return;
    }
    // Empty WYSIWYG anchors (e.g., `<a href="..."><br></a>`) have no visible link text.
    if (!label) {
      if (raw.includes('\n')) emitRaw('\n');
      return;
    }
    const leadSpace = raw.length > 0 && isHorizontalSpace(raw.charCodeAt(0));
    const trailSpace = raw.length > 0 && isHorizontalSpace(raw.charCodeAt(raw.length - 1));
    const rendered = formatAnchorMarkdown(label, href);
    if (leadSpace) emitRaw(' ');
    emitRaw(rendered);
    if (trailSpace) emitRaw(' ');
  };

  const finishCell = (): void => {
    if (!currentCell) return;
    flushAnchor(false);
    const cell = currentCell;
    currentCell = undefined;
    if (!currentRow) {
      currentRow = [];
      tableRows.push(currentRow);
    }
    currentRow.push({
      colspan: cell.colspan,
      rowspan: cell.rowspan,
      text: formatTableCellText(cell.chunks.join('')),
    });
  };

  const finishRow = (): void => {
    finishCell();
    currentRow = undefined;
  };

  const finishTable = (): void => {
    finishRow();
    const md = renderTableToMarkdown(tableRows);
    tableRows = [];
    if (md) emitRaw(`\n\n${md}\n\n`);
  };

  let inSubheading = false;
  const subheadingParts: string[] = [];
  let superscript: { chunks: string[]; marker: number } | undefined;
  let textRunStart = -1;
  let textRunEnd = -1;

  const flushTextRun = (): void => {
    if (textRunStart === -1) return;
    const raw = bodyHtml.slice(textRunStart, textRunEnd);
    textRunStart = -1;
    textRunEnd = -1;
    const decoded = decodeHtmlTextNode(raw);
    const topList = listStack.at(-1);
    if (topList && !topList.inItem && collapseInlineWhitespace(decoded) === '') return;
    if (inSubheading && !activeAnchor) subheadingParts.push(decoded);
    else emitRaw(decoded);
  };

  scanHtml(bodyHtml, bodyLower, (tok) => {
    if (tok.kind === 'text') {
      if (textRunStart === -1) {
        textRunStart = tok.start;
        textRunEnd = tok.end;
      } else if (tok.start === textRunEnd) {
        textRunEnd = tok.end;
      } else {
        flushTextRun();
        textRunStart = tok.start;
        textRunEnd = tok.end;
      }
      return;
    }

    flushTextRun();

    /**
     * Reserve the caret in the active text buffer until the entire superscript is known.
     * A label or table cell has its own buffer, so digits cannot bleed across boundaries.
     */
    if (tok.tag === 'sup') {
      const chunks =
        activeAnchor?.chunks ?? (inSubheading ? subheadingParts : (currentCell?.chunks ?? out));
      if (tok.kind === 'open' && !tok.selfClosing && /\d$/.test(chunks.at(-1) ?? '')) {
        superscript = { chunks, marker: chunks.length };
        chunks.push('');
      } else {
        if (tok.kind === 'close' && superscript?.chunks === chunks) {
          const { marker } = superscript;
          if (/^[+−-]?\d+$/.test(chunks.slice(marker + 1).join(''))) chunks[marker] = '^';
        }
        superscript = undefined;
      }
      return;
    }

    if (tok.kind === 'open') {
      switch (tok.tag) {
        case 'table':
          if (tableDepth === 0) {
            flushAnchor(false);
            tableRows = [];
            currentRow = undefined;
            currentCell = undefined;
          }
          tableDepth++;
          break;
        case 'tr':
          if (tableDepth === 1) {
            finishCell();
            currentRow = [];
            tableRows.push(currentRow);
          } else if (tableDepth > 1) {
            emitRaw(' ');
          }
          break;
        case 'td':
        case 'th':
          if (tableDepth === 1) {
            finishCell();
            const attrs = parseAttributes(bodyHtml, tok.attrStart, tok.attrEnd);
            currentCell = {
              colspan: parseSpanAttr(attrs.get('colspan')),
              rowspan: parseSpanAttr(attrs.get('rowspan')),
              chunks: [],
            };
          } else if (tableDepth > 1) {
            emitRaw(' ');
          }
          break;
        case 'a': {
          flushAnchor(false);
          const attrs = parseAttributes(bodyHtml, tok.attrStart, tok.attrEnd);
          activeAnchor = {
            href: resolveHttpUrl(attrs.get('href'), pageUrl),
            titleAttr: attrs.get('title')?.trim() || undefined,
            chunks: [],
          };
          break;
        }
        case 'img': {
          const attrs = parseAttributes(bodyHtml, tok.attrStart, tok.attrEnd);
          const src = resolveHttpUrl(attrs.get('src'), pageUrl);
          if (src) {
            const alt =
              collapseInlineWhitespace(attrs.get('alt') ?? '') ||
              collapseInlineWhitespace(attrs.get('name') ?? '');
            emitRaw(formatMarkdownImage(alt, src));
          }
          break;
        }
        case 'br':
          emitRaw(tableDepth > 0 ? ' ' : '\n');
          break;
        case 'hr':
          if (tableDepth === 0) emitRaw('\n\n---\n\n');
          break;
        case 'ul':
        case 'ol':
          if (tableDepth === 0) {
            if (listStack.length === 0) emitRaw('\n\n');
            listStack.push({ kind: tok.tag, index: 0, inItem: false });
          }
          break;
        case 'li':
          if (tableDepth === 0) {
            const top = listStack.at(-1);
            if (top) {
              top.index++;
              top.inItem = true;
              const indent = '  '.repeat(listStack.length - 1);
              const marker = top.kind === 'ol' ? `${top.index}. ` : '- ';
              emitRaw(`\n${indent}${marker}`);
            } else {
              emitRaw('\n- ');
            }
          } else {
            emitRaw(' ');
          }
          break;
        case 'p': {
          if (tok.attrEnd > tok.attrStart) {
            const attrs = parseAttributes(bodyHtml, tok.attrStart, tok.attrEnd);
            if (hasClassToken(attrs.get('class'), 'annexeshead')) {
              inAnnexesParagraph = true;
            }
          }
          if (tableDepth > 0 || listStack.length > 0) {
            emitRaw(' ');
          } else {
            emitRaw('\n\n');
          }
          break;
        }
        case 'div':
        case 'blockquote':
          if (tableDepth > 0 || listStack.length > 0) emitRaw(' ');
          else emitRaw('\n\n');
          break;
        case 'h4':
        case 'h5':
        case 'h6':
          if (tableDepth === 0) {
            inSubheading = true;
            subheadingParts.length = 0;
          } else {
            emitRaw(' ');
          }
          break;
        default:
          break;
      }
      return;
    }

    // Closing tag
    switch (tok.tag) {
      case 'table':
        if (tableDepth > 0) {
          tableDepth--;
          if (tableDepth === 0) finishTable();
        }
        break;
      case 'tr':
        if (tableDepth === 1) finishRow();
        break;
      case 'td':
      case 'th':
        if (tableDepth === 1) finishCell();
        break;
      case 'a':
        if (inSubheading && activeAnchor) {
          const { chunks, href } = activeAnchor;
          activeAnchor = undefined;
          const label = collapseInlineWhitespace(chunks.join(''));
          if (label) {
            const rendered = href ? formatAnchorMarkdown(label, href) : label;
            subheadingParts.push(rendered);
          }
        } else {
          flushAnchor(true);
        }
        break;
      case 'li':
        if (tableDepth === 0) {
          const top = listStack.at(-1);
          if (top) top.inItem = false;
        }
        break;
      case 'ul':
      case 'ol':
        if (tableDepth === 0) {
          listStack.pop();
          if (listStack.length === 0) emitRaw('\n\n');
        }
        break;
      case 'p':
        inAnnexesParagraph = false;
        if (tableDepth > 0 || listStack.length > 0) emitRaw(' ');
        else emitRaw('\n\n');
        break;
      case 'div':
      case 'blockquote':
        if (tableDepth > 0 || listStack.length > 0) emitRaw(' ');
        else emitRaw('\n\n');
        break;
      case 'h4':
      case 'h5':
      case 'h6':
        if (inSubheading) {
          inSubheading = false;
          const heading = collapseInlineWhitespace(subheadingParts.join(''));
          if (heading) emitRaw(`\n\n#### ${heading}\n\n`);
        }
        break;
      default:
        break;
    }
  });

  flushTextRun();
  flushAnchor(false);
  if (tableDepth > 0) finishTable();
  return collapseMarkdownWhitespace(out.join(''));
}

type SpecialPanelKind = 'annex' | 'footnote' | 'relatedmd';

interface RawSectionSlice {
  bodyEnd: number;
  bodyStart: number;
  id: string;
  number: string;
  title: string;
}

interface SpecialPanelSlice {
  bodyEnd: number;
  bodyStart: number;
  kind: SpecialPanelKind;
}

function isSubsectionHeadingTag(tag: string): boolean {
  return tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6';
}

/**
 * Partition `<div id="detailContentDisseminated">` into ordered concept section slices
 * and trailing `relatedmd`/`annex`/`footnote` panel slices in a single linear pass.
 *
 * Handles both Eurostat live accordion templates: `<button><h2>...</h2></button>` with
 * `<h3>` subsections and `<button><div><span>...</span></div></button>` with `<h4>`–`<h6>`
 * subsections carrying `<a class="bookm-concept">`, while leaving body `<h4>`–`<h6>`
 * without a `bookm-concept` anchor intact for inline rendering.
 */
function partitionDetailContent(
  detailHtml: string,
  detailLower: string,
): {
  rawSections: RawSectionSlice[];
  specialPanels: SpecialPanelSlice[];
} {
  const rawSections: RawSectionSlice[] = [];
  const specialPanels: SpecialPanelSlice[] = [];

  let activeSection: RawSectionSlice | undefined;
  let activeSpecial: SpecialPanelSlice | undefined;

  let activeButtonStart: number | undefined;
  const buttonTextParts: string[] = [];
  let pendingAnchorStart: number | undefined;
  let pendingConceptId: string | undefined;
  let pendingSpecial: SpecialPanelKind | undefined;
  let awaitingButtonCloseForBody: RawSectionSlice | SpecialPanelSlice | undefined;

  let inH2 = false;
  let h2Start = -1;
  const h2TextParts: string[] = [];

  let activeSubheadingTag: string | undefined;
  let subHeadingStart = -1;
  let subHeadingConceptId: string | undefined;
  const subHeadingTextParts: string[] = [];

  const closeCurrentBody = (endPos: number): void => {
    if (activeSection) {
      activeSection.bodyEnd = endPos;
      activeSection = undefined;
    }
    if (activeSpecial) {
      activeSpecial.bodyEnd = endPos;
      activeSpecial = undefined;
    }
  };

  const finalizeTopLevel = (
    boundary: number,
    bodyStart: number,
    rawHeading: string,
    waitForButtonClose: boolean,
  ): void => {
    closeCurrentBody(boundary);
    if (pendingSpecial !== undefined) {
      const panel: SpecialPanelSlice = {
        kind: pendingSpecial,
        bodyStart,
        bodyEnd: detailHtml.length,
      };
      specialPanels.push(panel);
      activeSpecial = panel;
      if (waitForButtonClose) awaitingButtonCloseForBody = panel;
      pendingSpecial = undefined;
      pendingAnchorStart = undefined;
    } else if (pendingConceptId !== undefined) {
      const { number, title } = splitSectionHeading(rawHeading);
      const section: RawSectionSlice = {
        id: pendingConceptId,
        number,
        title,
        bodyStart,
        bodyEnd: detailHtml.length,
      };
      rawSections.push(section);
      activeSection = section;
      if (waitForButtonClose) awaitingButtonCloseForBody = section;
      pendingConceptId = undefined;
      pendingAnchorStart = undefined;
    }
  };

  scanHtml(detailHtml, detailLower, (tok) => {
    if (tok.kind === 'text') {
      if (inH2) {
        h2TextParts.push(decodeHtmlEntities(detailHtml.slice(tok.start, tok.end)));
      } else if (activeSubheadingTag !== undefined) {
        subHeadingTextParts.push(decodeHtmlEntities(detailHtml.slice(tok.start, tok.end)));
      } else if (activeButtonStart !== undefined) {
        buttonTextParts.push(decodeHtmlEntities(detailHtml.slice(tok.start, tok.end)));
      }
      return;
    }

    if (tok.kind === 'open') {
      if (tok.tag === 'button') {
        activeButtonStart = tok.start;
        buttonTextParts.length = 0;
        return;
      }
      if (tok.tag === 'h2') {
        inH2 = true;
        h2Start = tok.start;
        h2TextParts.length = 0;
        return;
      }
      if (activeButtonStart === undefined && isSubsectionHeadingTag(tok.tag)) {
        activeSubheadingTag = tok.tag;
        subHeadingStart = tok.start;
        subHeadingConceptId = undefined;
        subHeadingTextParts.length = 0;
        return;
      }
      if (tok.tag === 'a') {
        const attrs = parseAttributes(detailHtml, tok.attrStart, tok.attrEnd);
        if (!hasClassToken(attrs.get('class'), 'bookm-concept')) return;
        const name = attrs.get('name')?.trim();
        if (!name) return;
        const nameLower = name.toLowerCase();

        if (nameLower === 'relatedmddisseminated') {
          pendingSpecial = 'relatedmd';
          pendingConceptId = undefined;
          pendingAnchorStart ??= tok.start;
          return;
        }
        if (nameLower === 'annexdisseminated') {
          pendingSpecial = 'annex';
          pendingConceptId = undefined;
          pendingAnchorStart ??= tok.start;
          return;
        }
        if (nameLower === 'footnotedisseminated') {
          pendingSpecial = 'footnote';
          pendingConceptId = undefined;
          pendingAnchorStart ??= tok.start;
          return;
        }
        // Skip duplicate `*Disseminated` bookmark anchors (e.g., `coher_comparDisseminated`).
        if (nameLower.endsWith('disseminated')) return;

        if (activeSubheadingTag !== undefined) {
          subHeadingConceptId ??= name;
        } else {
          pendingConceptId ??= name;
          pendingAnchorStart ??= tok.start;
        }
      }
      return;
    }

    // Closing tag
    if (tok.tag === 'h2' && inH2) {
      inH2 = false;
      if (pendingSpecial !== undefined || pendingConceptId !== undefined) {
        const boundary =
          activeButtonStart !== undefined && pendingAnchorStart !== undefined
            ? Math.min(activeButtonStart, pendingAnchorStart)
            : (activeButtonStart ??
              (pendingAnchorStart !== undefined ? Math.min(pendingAnchorStart, h2Start) : h2Start));
        finalizeTopLevel(boundary, tok.end, h2TextParts.join(''), activeButtonStart !== undefined);
      }
      return;
    }

    if (tok.tag === 'button') {
      inH2 = false;
      if (awaitingButtonCloseForBody) {
        awaitingButtonCloseForBody.bodyStart = tok.end;
        awaitingButtonCloseForBody = undefined;
      } else if (pendingSpecial !== undefined || pendingConceptId !== undefined) {
        const boundary =
          activeButtonStart !== undefined && pendingAnchorStart !== undefined
            ? Math.min(activeButtonStart, pendingAnchorStart)
            : (activeButtonStart ?? pendingAnchorStart ?? tok.start);
        finalizeTopLevel(boundary, tok.end, buttonTextParts.join(''), false);
      }
      activeButtonStart = undefined;
      buttonTextParts.length = 0;
      return;
    }

    if (activeSubheadingTag !== undefined && tok.tag === activeSubheadingTag) {
      activeSubheadingTag = undefined;
      if (subHeadingConceptId !== undefined) {
        closeCurrentBody(subHeadingStart);
        const { number, title } = splitSectionHeading(subHeadingTextParts.join(''));
        const section: RawSectionSlice = {
          id: subHeadingConceptId,
          number,
          title,
          bodyStart: tok.end,
          bodyEnd: detailHtml.length,
        };
        rawSections.push(section);
        activeSection = section;
        subHeadingConceptId = undefined;
      }
    }
  });

  closeCurrentBody(detailHtml.length);
  return { rawSections, specialPanels };
}

/**
 * Older national reports use layout tables. Strip only the wrapper cells, leaving
 * nested data tables intact for the shared Markdown renderer. Offsets refer to the
 * joined cell contents, so each body still renders in a single pass.
 */
function partitionLegacyContent(html: string, lower: string) {
  const rawSections: RawSectionSlice[] = [];
  const specialPanels: SpecialPanelSlice[] = [];
  const parts: string[] = [];
  let length = 0;
  let headerEnd = html.length;
  let active: RawSectionSlice | SpecialPanelSlice | undefined;
  let cell: 'heading' | 'body' | undefined;
  let depth = 0;
  let start = 0;
  let annexStart: number | undefined;
  let id: string | undefined;
  let nestedTitle = false;
  const heading: string[] = [];

  const append = (fragment: string) => {
    if (!active) return;
    parts.push(fragment);
    length += fragment.length;
    active.bodyEnd = length;
  };

  const finishHeading = () => {
    const key = id?.toLowerCase();
    if (key === 'relatedmd' || key === 'annex' || key === 'footnote') {
      active = { kind: key, bodyStart: length, bodyEnd: length };
      specialPanels.push(active);
      return;
    }
    const { number, title } = splitSectionHeading(heading.join(''));
    if (!number) return;
    if (!id) {
      // The text is source HTML, decoded only when rendering this inline heading.
      append(`<h4>${heading.join('')}</h4>`);
      return;
    }
    active = { id, number, title: decodeHtmlEntities(title), bodyStart: length, bodyEnd: length };
    rawSections.push(active);
  };

  scanHtml(html, lower, (tok) => {
    if (!cell) {
      if (tok.kind !== 'open' || tok.tag !== 'td' || tok.selfClosing) return;
      const classes = parseAttributes(html, tok.attrStart, tok.attrEnd).get('class');
      if (hasClassToken(classes, 'cl-content')) {
        if (!active) return;
        cell = 'body';
        annexStart = undefined;
      } else if (classes && /(?:^|\s)cl-level[1-4](?:\s|$)/i.test(classes)) {
        cell = 'heading';
        headerEnd = Math.min(headerEnd, tok.start);
        heading.length = 0;
        id = undefined;
      } else return;
      depth = 1;
      start = tok.end;
      return;
    }
    if (tok.tag === 'td' && !tok.selfClosing) {
      if (tok.kind === 'open') {
        depth++;
        if (cell === 'heading' && depth === 2) {
          nestedTitle = hasClassToken(
            parseAttributes(html, tok.attrStart, tok.attrEnd).get('class'),
            'cl-level1-noborder',
          );
        }
      } else if (--depth === 0) {
        if (cell === 'heading') finishHeading();
        else {
          if (annexStart !== undefined) {
            specialPanels.push({
              kind: 'annex',
              bodyStart: length + annexStart - start,
              bodyEnd: length + tok.start - start,
            });
          }
          append(html.slice(start, tok.start));
          append('<br><br>');
        }
        cell = undefined;
      }
    } else if (cell === 'heading') {
      if (tok.kind === 'text' && (depth === 1 || nestedTitle)) {
        heading.push(html.slice(tok.start, tok.end));
      } else if (depth === 1 && tok.kind === 'open' && tok.tag === 'a' && !id) {
        id = parseAttributes(html, tok.attrStart, tok.attrEnd)
          .get('name')
          ?.trim()
          .replace(/Disseminated$/i, '');
      }
    } else if (tok.kind === 'open' && tok.tag === 'span' && annexStart === undefined) {
      const classes = parseAttributes(html, tok.attrStart, tok.attrEnd).get('class');
      if (hasClassToken(classes, 'annexeshead')) annexStart = tok.end;
    }
  });
  const detailHtml = parts.join('');
  return {
    rawSections,
    specialPanels,
    headerEnd,
    detailHtml,
    detailLower: toAsciiLowerCase(detailHtml),
  };
}

function partitionPage(html: string, lower: string) {
  const bounds = findBalancedDivContent(html, lower, 'detailcontentdisseminated');
  if (!bounds) return partitionLegacyContent(html, lower);
  const detailHtml = html.slice(bounds.start, bounds.end);
  const detailLower = lower.slice(bounds.start, bounds.end);
  return {
    ...partitionDetailContent(detailHtml, detailLower),
    headerEnd: bounds.start,
    detailHtml,
    detailLower,
  };
}

/** True when `childNumber` lies under `parentNumber` by dotted Eurostat numbering (`"15.1"` under `"15"`). */
function isDescendantNumber(childNumber: string, parentNumber: string): boolean {
  return parentNumber !== '' && childNumber.startsWith(`${parentNumber}.`);
}

/**
 * Parse a Eurostat ESMS/SIMS/ESMS-IP2/ESQRS HTML page into its structured outline,
 * non-empty section subtrees, related documents, and annexes in linear O(n) time.
 *
 * Rejects HTTP 200 HTML without recognizable concepts as a non-retryable `upstream_fault`.
 */
export function parseEsmsHtml(
  html: string,
  document: string,
  pageUrl: string,
  allowedHosts: ReadonlySet<string>,
): ParsedMethodologyDocument {
  const lower = toAsciiLowerCase(html);
  const { rawSections, specialPanels, headerEnd, detailHtml, detailLower } = partitionPage(
    html,
    lower,
  );

  if (rawSections.length === 0) {
    throw serviceUnavailable(
      `Eurostat returned an unreadable methodology page for "${document}" (no methodology sections found).`,
      { reason: 'upstream_fault', document, retryable: false },
    );
  }

  const inlineAnnexes: MethodologyAnnex[] = [];
  const header = extractPageHeader(
    html.slice(0, headerEnd),
    lower.slice(0, headerEnd),
    pageUrl,
    allowedHosts,
  );
  const renderedRaw = rawSections.map((raw) => {
    const bodyHtml =
      raw.bodyEnd > raw.bodyStart ? detailHtml.slice(raw.bodyStart, raw.bodyEnd) : '';
    const bodyLower =
      raw.bodyEnd > raw.bodyStart ? detailLower.slice(raw.bodyStart, raw.bodyEnd) : '';
    const content = bodyHtml ? renderSectionBody(bodyHtml, bodyLower, pageUrl, inlineAnnexes) : '';
    return {
      id: raw.id,
      number: raw.number,
      title: raw.title,
      content,
    };
  });

  // Extract `lastUpdated` from `meta_last_update` when present and non-empty.
  const metaLastUpdate = renderedRaw.find((s) => s.id.toLowerCase() === 'meta_last_update');
  const lastUpdated = metaLastUpdate?.content
    ? collapseInlineWhitespace(metaLastUpdate.content)
    : undefined;

  // Build non-empty section array and dotted-prefix parent-child subtrees in O(M) time.
  const sections: MethodologySection[] = [];
  const nodes = renderedRaw.map((item) => ({
    item,
    indices: [] as number[],
    length: 0,
  }));
  const ancestorStack: Array<(typeof nodes)[number]> = [];
  for (const node of nodes) {
    while (ancestorStack.length > 0) {
      const top = ancestorStack.at(-1);
      if (!top || isDescendantNumber(node.item.number, top.item.number)) break;
      ancestorStack.pop();
    }
    if (node.item.content.length > 0) {
      const idx = sections.push(node.item) - 1;
      const len = node.item.content.length;
      node.indices.push(idx);
      node.length += len;
      for (const anc of ancestorStack) {
        anc.indices.push(idx);
        anc.length += len;
      }
    }
    if (node.item.number !== '') ancestorStack.push(node);
  }

  const outline: MethodologyOutlineEntry[] = [];
  const sectionSubtrees = new Map<string, readonly number[]>();
  for (const { item, indices, length } of nodes) {
    if (indices.length === 0 || length === 0) continue;
    outline.push({ id: item.id, number: item.number, title: item.title, length });
    const foldedId = item.id.toLowerCase();
    if (!sectionSubtrees.has(foldedId)) {
      sectionSubtrees.set(foldedId, indices);
    }
  }

  // Collect related documents (deduplicated by slug, self-links omitted):
  // 1. relatedmdDisseminated panel, 2. toEuropeanFile button, 3. nationalMetadataListDisseminated.
  const relatedDocuments: RelatedMethodologyDocument[] = [];
  const seenDocs = new Set<string>([document.toLowerCase()]);
  const addRelated = (doc: RelatedMethodologyDocument): void => {
    const slug = doc.document.toLowerCase();
    if (seenDocs.has(slug)) return;
    seenDocs.add(slug);
    relatedDocuments.push({ document: slug, title: doc.title });
  };

  // Collect annexes (deduplicated by resolved URL):
  // 1. annexDisseminated panel, 2. footnoteDisseminated panel, 3. inline annexesHead blocks.
  const annexes: MethodologyAnnex[] = [];
  const seenAnnexUrls = new Set<string>();
  const addAnnex = (annex: MethodologyAnnex): void => {
    if (seenAnnexUrls.has(annex.url)) return;
    seenAnnexUrls.add(annex.url);
    annexes.push(annex);
  };

  for (const panel of specialPanels) {
    if (panel.bodyEnd <= panel.bodyStart) continue;
    const panelHtml = detailHtml.slice(panel.bodyStart, panel.bodyEnd);
    const panelLower = detailLower.slice(panel.bodyStart, panel.bodyEnd);
    const links = extractPanelLinks(panelHtml, panelLower, pageUrl);
    if (panel.kind === 'relatedmd') {
      for (const link of links) {
        const slug = extractMetadataSlugFromUrl(link.url, allowedHosts);
        if (slug) addRelated({ document: slug, title: link.label });
      }
    } else {
      for (const link of links) {
        addAnnex({ title: link.label, url: link.url });
      }
    }
  }

  if (header.euParent) addRelated(header.euParent);
  for (const nat of header.nationalDocs) addRelated(nat);
  for (const inline of inlineAnnexes) addAnnex(inline);

  /**
   * Sliced strings pin `html` and `toAsciiLowerCase(html)` in memory on both V8 and
   * JavaScriptCore (~4x real-page overhead in `BoundedCache`). `structuredClone`
   * preserves `sectionSubtrees` (`Map`) while copying every string out of the source HTML.
   */
  return structuredClone({
    document,
    title: header.title ?? document,
    ...(header.compilingAgency && { compilingAgency: header.compilingAgency }),
    url: pageUrl,
    ...(lastUpdated && { lastUpdated }),
    outline,
    relatedDocuments,
    annexes,
    sections,
    sectionSubtrees,
  });
}
