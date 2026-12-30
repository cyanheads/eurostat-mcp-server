/**
 * @fileoverview Unit tests and linear-time CPU bounds for {@link foldForMatch}, shared across
 * catalogue search, dimension-value filters, and release calendar search.
 * @module tests/services/fold-for-match.test
 */

import { describe, expect, it } from 'vitest';
import {
  foldSearchText,
  occursAsWholeWord,
  occursAtWordStart,
} from '@/services/eurostat-catalogue/search-text.js';
import { foldForMatch, searchWords } from '@/services/fold-for-match.js';

describe('searchWords', () => {
  it.each([
    ['“Łódzkie” / – "years," ;?!', ['lodzkie', 'years']],
    ["'d’Aosta'; ?!", ["d'aosta"]],
    [
      'R & D Rev. 2 (%) (HICP) R&D 65+ DS-045409',
      ['r', '&', 'd', 'rev.', '2', '(%)', '(hicp)', 'r&d', '65+', 'ds-045409'],
    ],
    ['--- // ?!', ['---', '//', '?!']],
    ['GDP /', ['gdp']],
    ['a,b ;:!x!?', ['a,b', 'x']],
  ] as const)('normalizes %s without changing internal punctuation', (query, expected) => {
    expect(searchWords(query).tokens).toEqual(expected);
  });
});

describe('foldForMatch (characterization of existing behavior)', () => {
  it.each<[string, string]>([
    ['', ''],
    ['Hello World', 'hello world'],
    ['DE_EDDF', 'de_eddf'],
    ['HICP - monthly data', 'hicp - monthly data'],
    ['Zürich', 'zurich'],
    ['Zu\u0308rich', 'zurich'],
    ['vis-à-vis', 'vis-a-vis'],
    ['Köln', 'koln'],
    ['Västsverige', 'vastsverige'],
    ['İstanbul', 'istanbul'],
    ['Straße', 'straße'],
    ['STRAẞE', 'straße'],
    ['strasse', 'strasse'],
    ['münchen', 'munchen'],
    ['MUENCHEN', 'muenchen'],
    ['\u0301', ''],
    ['   ', '   '],
    ['a\u0301\u0327', 'a'],
  ])('folds %j to %j', (input, expected) => {
    expect(foldForMatch(input)).toBe(expected);
  });

  it('keeps ß distinct from ss and leaves Västsverige unmatched by vastra', () => {
    expect(foldForMatch('Straße')).not.toBe(foldForMatch('strasse'));
    expect(foldForMatch('Västsverige')).not.toContain(foldForMatch('vastra'));
    expect(foldForMatch('MUENCHEN')).not.toContain(foldForMatch('münchen'));
  });

  it('preserves whitespace-only and combining-mark-only behavior through foldSearchText', () => {
    expect(foldSearchText('HICP - monthly data')).toBe('hicp-monthly data');
    expect(foldSearchText('Rev. 2')).toBe('rev.2');
    expect(foldSearchText('\u0301')).toBe('');
  });
});

describe('foldForMatch post-NFKD quotes, dashes, and non-decomposing Latin letters (#135)', () => {
  it.each<[string, string]>([
    // Single quotes
    ['\u2018', "'"],
    ['\u2019', "'"],
    ['\u201b', "'"],
    // Double quotes
    ['\u201c', '"'],
    ['\u201d', '"'],
    ['\u201e', '"'],
    // Dashes and minus
    ['\u2010', '-'],
    ['\u2011', '-'],
    ['\u2012', '-'],
    ['\u2013', '-'],
    ['\u2014', '-'],
    ['\u2015', '-'],
    ['\u2212', '-'],
    // Non-decomposing Latin letters (lowercase, uppercase, accented)
    ['ł', 'l'],
    ['Ł', 'l'],
    ['ø', 'o'],
    ['Ø', 'o'],
    ['ǿ', 'o'],
    ['Ǿ', 'o'],
    ['đ', 'd'],
    ['Đ', 'd'],
    ['ð', 'd'],
    ['Ð', 'd'],
    ['ħ', 'h'],
    ['Ħ', 'h'],
    ['ı', 'i'],
    ['æ', 'ae'],
    ['Æ', 'ae'],
    ['ǽ', 'ae'],
    ['Ǽ', 'ae'],
    ['þ', 'th'],
    ['Þ', 'th'],
    // Combining marks interleaved with mapped characters
    ['ł\u0301', 'l'],
    ['\u2019\u0301', "'"],
    ['\u0301\u0308', ''],
    ['   \u2013   ', '   -   '],
    // Live Eurostat labels and queries
    ['Łódzkie', 'lodzkie'],
    ['Østsjælland', 'ostsjaelland'],
    ['Đakovica', 'dakovica'],
    ['Höfuðborgarsvæði', 'hofudborgarsvaedi'],
    ['Għawdex', 'ghawdex'],
    ['Kırklareli', 'kirklareli'],
    ['İstanbul', 'istanbul'],
    ['Þingeyri', 'thingeyri'],
    ['Valle d’Aosta/Vallée d’Aoste', "valle d'aosta/vallee d'aoste"],
    ['Côte d’Ivoire', "cote d'ivoire"],
    ['Byen København', 'byen kobenhavn'],
    ['HICP – monthly data', 'hicp - monthly data'],
    ['EU Blue Card holders’ family members', "eu blue card holders' family members"],
  ])('maps %j to %j', (input, expected) => {
    expect(foldForMatch(input)).toBe(expected);
  });

  it('preserves punctuation-spacing and word-boundary parity in foldSearchText', () => {
    const pairs: Array<[string, string]> = [
      ['HICP – monthly data', 'HICP - monthly data'],
      ['Centre — Val de Loire', 'Centre - Val de Loire'],
      ['2020–2025', '2020-2025'],
      ['−5%', '-5%'],
      ['“quoted”', '"quoted"'],
      ['„quoted“', '"quoted"'],
      ["EU Blue Card holders' family members", 'EU Blue Card holders’ family members'],
      ["Valle d'Aosta", 'Valle d’Aosta'],
      ['Euro area – 21 countries', 'Euro area - 21 countries'],
    ];
    for (const [a, b] of pairs) {
      expect(foldSearchText(a)).toBe(foldSearchText(b));
    }
    expect(foldSearchText('HICP – monthly data')).toBe('hicp-monthly data');
    expect(occursAtWordStart(foldSearchText('Euro area – 21 countries'), '21')).toBe(true);
    expect(occursAsWholeWord(foldSearchText('Centre — Val de Loire'), 'val')).toBe(true);
    expect(occursAtWordStart(foldSearchText('Valle d’Aosta'), 'aosta')).toBe(true);
  });
});

describe('foldForMatch linear-time scaling (#135)', () => {
  function cpuMsPerCall(run: () => unknown, batch: number): number {
    let best = Number.POSITIVE_INFINITY;
    for (let measurement = 0; measurement < 5; measurement++) {
      const before = process.threadCpuUsage();
      for (let call = 0; call < batch; call++) run();
      const { user, system } = process.threadCpuUsage(before);
      best = Math.min(best, (user + system) / 1000 / batch);
    }
    return best;
  }

  function expectLinearSpan(
    make: (size: number) => string,
    expected: (size: number) => string,
    sizes: readonly number[],
  ): void {
    const first = sizes[0] as number;
    const inputs = new Map(sizes.map((size) => [size, make(size)]));
    const batchOf = (size: number) => Math.max(1, Math.round(80_000 / size));

    for (const size of sizes) {
      expect(foldForMatch(inputs.get(size) as string), `output at ${size} characters`).toBe(
        expected(size),
      );
    }

    for (let warm = 0; warm < 24; warm++) {
      foldForMatch(inputs.get(first) as string);
    }

    let lastRatio = 0;
    for (const size of sizes.slice(1)) {
      let bestRatio = Number.POSITIVE_INFINITY;
      let bestMs = Number.POSITIVE_INFINITY;
      for (let pair = 0; pair < 3; pair++) {
        const base = Math.max(
          cpuMsPerCall(() => foldForMatch(inputs.get(first) as string), batchOf(first)),
          0.001,
        );
        const ms = cpuMsPerCall(() => foldForMatch(inputs.get(size) as string), batchOf(size));
        bestMs = Math.min(bestMs, ms);
        bestRatio = Math.min(bestRatio, ms / base);
      }
      lastRatio = bestRatio;
      expect(bestMs, `${size} characters`).toBeLessThan(100);
      expect(bestRatio, `${size} characters`).toBeLessThan(4 * (size / first));
    }
    expect(lastRatio, 'full 64x span ratio').toBeLessThan(256);
  }

  const FULL_SPAN = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
  const MAPPED_UNIT = ['l', 'o', '-', "'", 'ae', 'th'] as const;
  const shapes: Array<[string, (n: number) => string, (n: number) => string]> = [
    ['plain ASCII letters', (n) => 'a'.repeat(n), (n) => 'a'.repeat(n)],
    [
      'mapped Latin letters and punctuation',
      (n) => 'łø–’æþ'.repeat(Math.ceil(n / 6)).slice(0, n),
      (n) => "lo-'aeth".repeat(Math.floor(n / 6)) + MAPPED_UNIT.slice(0, n % 6).join(''),
    ],
    [
      'decomposable accented letters',
      (n) => 'éàüñ'.repeat(Math.ceil(n / 4)).slice(0, n),
      (n) => 'eaun'.repeat(Math.ceil(n / 4)).slice(0, n),
    ],
    [
      'a section mark, a digit, a blank and a letter',
      (n) => `${'§1 x'.repeat(n / 4)}\ny`,
      (n) => `${'§1 x'.repeat(n / 4)}\ny`,
    ],
    ['blanks and line breaks', (n) => '  \r\n'.repeat(n / 4), (n) => '  \r\n'.repeat(n / 4)],
    ['repeated angle openers', (n) => '<a'.repeat(n / 2), (n) => '<a'.repeat(n / 2)],
  ];

  it.each(shapes)(
    'stays linear over %s across 5k to 320k characters',
    (_name, make, expected) => {
      expectLinearSpan(make, expected, FULL_SPAN);
    },
    0,
  );
});
