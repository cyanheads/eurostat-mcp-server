/**
 * @fileoverview Unit and linear-time scaling tests for the shared earlier-NUTS / statistical-region
 * matcher, overlap detector, notice/format helpers, and `ESTAT:GEO` XML scanner (#134).
 * @module tests/services/earlier-regions.test
 */

import { describe, expect, it } from 'vitest';
import {
  analyzeEarlierRegions,
  earlierRegionsOverlapNotice,
  extractEarlierRegionVersion,
  formatEarlierRegionsLine,
  OVERLAPPING_CODES_LISTED,
  parseEarlierGeoRegionsXml,
} from '@/services/eurostat-data/earlier-regions.js';

describe('extractEarlierRegionVersion', () => {
  it.each([
    ['Kontinentalna Hrvatska (NUTS 2016)', 'NUTS 2016'],
    ['Utrecht (NUTS 2021)', 'NUTS 2021'],
    ['Lietuva (NUTS 2013)', 'NUTS 2013'],
    ['Oslo og Akershus (statistical region 2016)', 'statistical region 2016'],
    ['Vestlandet (statistical region 2021)', 'statistical region 2021'],
    ['Sjeverozapadna Hrvatska (former statistical region)', 'former statistical region'],
    // No leading space before opening parenthesis (live ESTAT:GEO FI16 and UKB)
    ['Uusimaa (suuralue)(NUTS 1995)', 'NUTS 1995'],
    ['Northern Ireland (UK)(NUTS 1995)', 'NUTS 1995'],
    // Trailing whitespace and line endings
    ['Utrecht (NUTS 2021)   \r\n', 'NUTS 2021'],
    // Multilingual labels carrying verbatim English marker
    ['Île-de-France (NUTS 2016)', 'NUTS 2016'],
    ['Südösterreich (NUTS 2006)', 'NUTS 2006'],
  ])('extracts version from %j -> %j', (label, expected) => {
    expect(extractEarlierRegionVersion(label)).toBe(expected);
  });

  it.each([
    'Germany',
    'European Union - 27 countries (from 2020)',
    'Uusimaa (suuralue)',
    'Northern Ireland (UK)',
    'Utrecht (NUTS 2021) extra',
    'Utrecht (NUTS 21)',
    'Utrecht (NUTS 20210)',
    'Region (former region)',
    'Region (statistical region)',
    'Not regionalised/Unknown NUTS 2',
    '',
    '   ',
  ])('returns undefined for non-marker label %j', (label) => {
    expect(extractEarlierRegionVersion(label)).toBeUndefined();
  });
});

describe('analyzeEarlierRegions', () => {
  const versions = new Map<string, string>([
    ['HR01', 'former statistical region'],
    ['HR04', 'NUTS 2016'],
    ['LT00', 'NUTS 2013'],
    ['NL31', 'NUTS 2021'],
    ['NL33', 'NUTS 2021'],
    ['NO01', 'statistical region 2016'],
    ['NO03', 'statistical region 2016'],
    ['NO04', 'statistical region 2016'],
    ['NO05', 'statistical region 2016'],
    ['PT16', 'NUTS 2021'],
    ['PT17', 'NUTS 2021'],
    ['PT18', 'NUTS 2021'],
    ['UKC1', 'NUTS 2021'],
    ['UKI1', 'NUTS 2010'],
    ['UKI3', 'NUTS 2021'],
    ['UKM2', 'NUTS 2013'],
    ['UKM7', 'NUTS 2021'],
    ['NO06', 'statistical region 2021'],
    ['UKC2', 'NUTS 2021'],
    ['UKD1', 'NUTS 2021'],
    ['UKZ', 'NUTS 2021'],
    ['UKZZ', 'NUTS 2021'],
    ['UKZZZ', 'NUTS 2021'],
    ['DE4', 'NUTS 2016'],
    ['DE40', 'NUTS 2016'],
    ['FR51_X_513', 'NUTS 2013'],
  ]);
  const versionOf = (code: string) => versions.get(code);

  it('flags only older dated peers across NUTS and statistical region vintages', () => {
    const result = analyzeEarlierRegions(
      [
        ['UKM7', 'UKI1', 'UKM2', 'UKI3', 'NO01', 'NO06'],
        ['UKM2', 'UKM7'],
      ],
      versionOf,
    );
    expect(result?.overlappingCodes).toEqual(['NO01', 'UKI1', 'UKM2']);
    expect(result?.earlierRegions).toContainEqual({
      version: 'NUTS 2021',
      codes: ['UKI3', 'UKM7'],
    });
  });

  it('does not order undated markers or compare different periods, levels or countries', () => {
    const result = analyzeEarlierRegions(
      [
        ['HR01', 'HR04'],
        ['UKM2', 'UKZZ', 'NO06', 'UKI'],
        ['UKI3', 'UKM7'],
      ],
      versionOf,
    );
    expect(result?.overlappingCodes).toEqual([]);
    expect(analyzeEarlierRegions([['HR01', 'HR02']], versionOf)?.overlappingCodes).toEqual([
      'HR01',
    ]);
  });

  it('groups marked codes ascending by version and code and names only overlapping codes', () => {
    const analysis = analyzeEarlierRegions(
      [
        [
          'HR02',
          'HR03',
          'HR04',
          'NL11',
          'NL31',
          'NL33',
          'PT11',
          'PT16',
          'PT17',
          'PT18',
          'NO01',
          'NO02',
          'NO03',
          'NO04',
          'NO05',
          'UKC1',
          'UKC2',
          'UKD1',
        ],
      ],
      versionOf,
    );
    expect(analysis).toEqual({
      earlierRegions: [
        { version: 'NUTS 2016', codes: ['HR04'] },
        {
          version: 'NUTS 2021',
          codes: ['NL31', 'NL33', 'PT16', 'PT17', 'PT18', 'UKC1', 'UKC2', 'UKD1'],
        },
        { version: 'statistical region 2016', codes: ['NO01', 'NO03', 'NO04', 'NO05'] },
      ],
      overlappingCodes: [
        'HR04',
        'NL31',
        'NL33',
        'NO01',
        'NO03',
        'NO04',
        'NO05',
        'PT16',
        'PT17',
        'PT18',
      ],
    });
  });

  it('detects overlap per period only, never across separate periods', () => {
    // NL31 alone in 2018 (no unmarked NL?? in 2018), NL35 alone in 2019 -> no overlap
    const nonOverlapping = analyzeEarlierRegions([['NL31'], ['NL35']], versionOf);
    expect(nonOverlapping).toEqual({
      earlierRegions: [{ version: 'NUTS 2021', codes: ['NL31'] }],
      overlappingCodes: [],
    });

    // NL31 beside unmarked NL11 in 2018, NL35/NL11 in 2019 -> overlaps via 2018
    const splitSeries = analyzeEarlierRegions(
      [
        ['NL11', 'NL31', 'NL33'],
        ['NL11', 'NL35', 'NL36'],
      ],
      versionOf,
    );
    expect(splitSeries).toEqual({
      earlierRegions: [{ version: 'NUTS 2021', codes: ['NL31', 'NL33'] }],
      overlappingCodes: ['NL31', 'NL33'],
    });
  });

  it('excludes Extra-Regio/Unknown sentinels and non-alphanumeric OTH codes from overlap checks', () => {
    // UK-only slice with unmarked UKX/UKXX/UKXXX, marked UKZ/UKZZ/UKZZZ, and OTH UKC-L
    const ukOnly = analyzeEarlierRegions(
      [['UKC1', 'UKC2', 'UKX', 'UKXX', 'UKXXX', 'UKZ', 'UKZZ', 'UKZZZ', 'UKC-L']],
      versionOf,
    );
    expect(ukOnly).toEqual({
      earlierRegions: [{ version: 'NUTS 2021', codes: ['UKC1', 'UKC2', 'UKZ', 'UKZZ', 'UKZZZ'] }],
      overlappingCodes: [],
    });

    // Unmarked Extra-Regio DEZZ does not trigger overlap for marked DE40
    const extraRegioOnly = analyzeEarlierRegions([['DE40', 'DEZZ']], versionOf);
    expect(extraRegioOnly).toEqual({
      earlierRegions: [{ version: 'NUTS 2016', codes: ['DE40'] }],
      overlappingCodes: [],
    });
  });

  it('requires same code length and alphanumeric NUTS shape for overlap', () => {
    // Marked NUTS 1 DE4 (len 3) beside unmarked NUTS 2 DE11 (len 4) -> different level
    const crossLevel = analyzeEarlierRegions([['DE4', 'DE11']], versionOf);
    expect(crossLevel).toEqual({
      earlierRegions: [{ version: 'NUTS 2016', codes: ['DE4'] }],
      overlappingCodes: [],
    });

    // Non-alphanumeric composite historical code FR51_X_513 stays in earlierRegions without overlapping
    const composite = analyzeEarlierRegions([['FR51_X_513', 'FR10']], versionOf);
    expect(composite).toEqual({
      earlierRegions: [{ version: 'NUTS 2013', codes: ['FR51_X_513'] }],
      overlappingCodes: [],
    });
  });

  it('returns undefined when no observed code carries an earlier-version marker', () => {
    expect(analyzeEarlierRegions([['DE', 'FR', 'EU27_2020']], versionOf)).toBeUndefined();
    expect(analyzeEarlierRegions([], versionOf)).toBeUndefined();
  });
});

describe('earlierRegionsOverlapNotice and formatEarlierRegionsLine', () => {
  it('lists up to 24 overlapping codes, states both possibilities, and never tells callers to drop them', () => {
    const notice = earlierRegionsOverlapNotice(['HR04', 'NL31', 'NL33']);
    expect(notice).toContain('HR04, NL31, NL33');
    expect(notice).toContain('earlierRegions');
    expect(notice).toContain('cover the same territory');
    expect(notice).toContain('only figure for its territory');
    expect(notice).not.toMatch(/\bdrop\b|\bremove\b|\bexclude\b/i);
    expect(notice).not.toContain('(+');
  });

  it('caps listed overlapping codes at 24 with an omitted count', () => {
    const codes = Array.from(
      { length: OVERLAPPING_CODES_LISTED + 3 },
      (_, i) => `DE${String(i + 10).padStart(2, '0')}`,
    );
    const notice = earlierRegionsOverlapNotice(codes);
    expect(notice).toContain(codes[0]);
    expect(notice).toContain(codes[OVERLAPPING_CODES_LISTED - 1]);
    expect(notice).not.toContain(codes[OVERLAPPING_CODES_LISTED]);
    expect(notice).toContain('(+3 more)');
  });

  it('keeps structuredContent notice free of Markdown escapes while formatEarlierRegionsLine escapes for content[]', () => {
    const notice = earlierRegionsOverlapNotice(['XX_1_', 'NL31']);
    expect(notice).toContain('(XX_1_, NL31; see earlierRegions)');
    expect(notice).not.toContain('\\_');

    const line = formatEarlierRegionsLine([{ version: 'NUTS_2021_', codes: ['XX_1_'] }]);
    expect(line).toBe('**Earlier region versions:** NUTS_2021\\_: XX_1\\_');
  });

  it('renders every version and code in formatEarlierRegionsLine', () => {
    const line = formatEarlierRegionsLine([
      { version: 'NUTS 2016', codes: ['HR04'] },
      { version: 'NUTS 2021', codes: ['NL31', 'NL33'] },
    ]);
    expect(line).toBe('**Earlier region versions:** NUTS 2016: HR04; NUTS 2021: NL31, NL33');
  });
});

describe('parseEarlierGeoRegionsXml', () => {
  const wrap = (body: string) =>
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<m:Structure xmlns:m="m" xmlns:s="s" xmlns:c="c"><m:Structures><s:Codelists>` +
    `<s:Codelist id="GEO"><c:Name xml:lang="en">Geopolitical entity (NUTS 2021)</c:Name>${body}</s:Codelist>` +
    `</s:Codelists></m:Structures></m:Structure>`;

  it('extracts marked codes, skips codelist header name, handles entities/quotes/comments/CDATA/unprefixed tags', () => {
    const xml = wrap(
      `<!-- <s:Code id="FAKE"><c:Name xml:lang="en">Fake (NUTS 2021)</c:Name></s:Code> -->` +
        `<![CDATA[<s:Code id="FAKE2"><c:Name xml:lang="en">Fake2 (NUTS 2021)</c:Name></s:Code>]]>` +
        `<s:Code id="DE"><c:Name xml:lang="en">Germany</c:Name></s:Code>` +
        `<s:Code id="FI16"><c:Name xml:lang="en">Uusimaa (suuralue)(NUTS 1995)</c:Name></s:Code>` +
        `<s:Code id='UKB'><c:Name xml:lang='en'>Northern Ireland (UK)(NUTS 1995)</c:Name></s:Code>` +
        `<s:Code id="HR01"><c:Name xml:lang="de">Deutsch</c:Name><c:Name xml:lang="en">Sjeverozapadna &amp; Hrvatska (former statistical region)</c:Name></s:Code>` +
        `<Code id="NO01"><Name xml:lang="EN">Oslo og Akershus (statistical region 2016)</Name></Code>` +
        `<s:Code id="SELF"/>`,
    );
    const map = parseEarlierGeoRegionsXml(xml);
    expect([...map.entries()].sort(([a], [b]) => (a < b ? -1 : 1))).toEqual([
      ['FI16', 'NUTS 1995'],
      ['HR01', 'former statistical region'],
      ['NO01', 'statistical region 2016'],
      ['UKB', 'NUTS 1995'],
    ]);
    expect(map.has('FAKE')).toBe(false);
    expect(map.has('FAKE2')).toBe(false);
    expect(map.has('DE')).toBe(false);
  });

  it('throws on DOCTYPE, empty codelist, truncated XML, or non-codelist bodies', () => {
    expect(() =>
      parseEarlierGeoRegionsXml('<!DOCTYPE foo><s:Codelist><s:Code id="DE"/></s:Codelist>'),
    ).toThrow(/DOCTYPE/);
    expect(() => parseEarlierGeoRegionsXml('<s:Codelist></s:Codelist>')).toThrow();
    expect(() =>
      parseEarlierGeoRegionsXml(
        '<s:Codelist><s:Code id="NL31"><c:Name xml:lang="en">Utrecht (NUTS 2021)</c:Name></s:Code>',
      ),
    ).toThrow();
    expect(() =>
      parseEarlierGeoRegionsXml('<html><body>503 Service Unavailable</body></html>'),
    ).toThrow();
  });
});

describe('earlier-regions linear-time scaling (#134)', () => {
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
    fn: (input: string) => unknown,
    make: (size: number) => string,
    assertOutcome: (input: string, size: number) => void,
    expectThrow: boolean,
    sizes: readonly number[],
  ): void {
    const first = sizes[0] as number;
    const inputs = new Map(sizes.map((size) => [size, make(size)]));
    const batchOf = (size: number) => Math.max(1, Math.round(40_000 / size));
    const runTimed = expectThrow
      ? (input: string) => {
          try {
            return fn(input);
          } catch {
            return;
          }
        }
      : fn;

    for (const size of sizes) {
      assertOutcome(inputs.get(size) as string, size);
    }

    for (let warm = 0; warm < 24; warm++) {
      runTimed(inputs.get(first) as string);
    }

    let lastRatio = 0;
    for (const size of sizes.slice(1)) {
      let bestRatio = Number.POSITIVE_INFINITY;
      let bestMs = Number.POSITIVE_INFINITY;
      for (let pair = 0; pair < 3; pair++) {
        const base = Math.max(
          cpuMsPerCall(() => runTimed(inputs.get(first) as string), batchOf(first)),
          0.002,
        );
        const ms = cpuMsPerCall(() => runTimed(inputs.get(size) as string), batchOf(size));
        bestMs = Math.min(bestMs, ms);
        bestRatio = Math.min(bestRatio, ms / base);
      }
      lastRatio = bestRatio;
      expect(bestMs, `${size} characters`).toBeLessThan(200);
      expect(bestRatio, `${size} characters`).toBeLessThan(4 * (size / first));
    }
    expect(lastRatio, 'full 64x span ratio').toBeLessThan(256);
  }

  const FULL_SPAN = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000];

  const xmlShapes: Array<[string, (n: number) => string, boolean]> = [
    [
      'repeated code tag prefixes',
      (n) => '<s:Code id="DE" '.repeat(Math.ceil(n / 16)).slice(0, n),
      true,
    ],
    [
      'nested angle brackets',
      (n) => `${'<a'.repeat(Math.floor(n / 3))}${'>'.repeat(Math.floor(n / 3))}`,
      true,
    ],
    [
      'repeated name tag openers',
      (n) => `<s:Code id="DE">${'<c:Name xml:lang="en">'.repeat(Math.ceil(n / 22)).slice(0, n)}`,
      true,
    ],
    [
      'tag opener with whitespace run',
      (n) =>
        `<s:Code${' '.repeat(n)}><s:Code id="DE"><c:Name xml:lang="en">Germany</c:Name></s:Code></s:Codelist>`,
      false,
    ],
    ['section mark lines', (n) => `${'§1 x'.repeat(n / 4)}\ny`, true],
    ['blank crlf lines', (n) => '  \r\n'.repeat(n / 4), true],
  ];

  it.each(xmlShapes)(
    'XML scanner stays linear over %s across 5k to 320k characters',
    (_name, make, throwsIncomplete) => {
      expectLinearSpan(
        parseEarlierGeoRegionsXml,
        make,
        (input, size) => {
          if (throwsIncomplete) {
            expect(() => parseEarlierGeoRegionsXml(input), `${size} characters`).toThrow(
              'GEO codelist XML was incomplete or contained no Code elements',
            );
          } else {
            expect(parseEarlierGeoRegionsXml(input), `${size} characters`).toEqual(new Map());
          }
        },
        throwsIncomplete,
        FULL_SPAN,
      );
    },
    0,
  );

  const labelShapes: Array<[string, (n: number) => string]> = [
    [
      'repeated marker-shaped text',
      (n) => `${'(NUTS 2021)   '.repeat(Math.ceil(n / 14)).slice(0, n)}x`,
    ],
    ['repeated opening parens', (n) => `${'('.repeat(n)})`],
    ['section mark lines', (n) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['blank crlf lines', (n) => '  \r\n'.repeat(n / 4)],
  ];

  it.each(labelShapes)(
    'label extractor stays linear over %s across 5k to 320k characters',
    (_name, make) => {
      expectLinearSpan(
        extractEarlierRegionVersion,
        make,
        (input, size) => {
          expect(extractEarlierRegionVersion(input), `${size} characters`).toBeUndefined();
        },
        false,
        FULL_SPAN,
      );
    },
    0,
  );
});
