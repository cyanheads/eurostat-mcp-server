/**
 * @fileoverview Tests for the dimension value index: loading Eurostat's metabase and codelist
 * dump as streams (over excerpts cut from both), and matching words at word starts of the
 * labels, including the timing of that matching over caller-sized text.
 * @module tests/services/dimension-value-index.test
 */

import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { requestContextService } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as serverConfig from '@/config/server-config.js';
import {
  buildDimensionValueIndex,
  type DimensionValueIndex,
  fetchDimensionValueIndex,
} from '@/services/eurostat-catalogue/dimension-value-index.js';
import {
  foldSearchText,
  occursAsWholeWord,
  occursAtWordStart,
  singularsOf,
} from '@/services/eurostat-catalogue/search-text.js';

const FIXTURES = new URL('../fixtures/dimension-value-index/', import.meta.url);
/** Real metabase lines for nine datasets, a few values each, `time` rows included. */
const METABASE = readFileSync(new URL('metabase-excerpt.tsv', FIXTURES), 'utf8');
/** The codelist dump's header and footer around the codes those lines list, each verbatim. */
const CODELISTS = readFileSync(new URL('codelists-excerpt.xml', FIXTURES), 'utf8');

const DATASETS = [
  'aact_eaa01_r_h',
  'hlth_rs_grd',
  'hlth_rs_grd2',
  'hlth_rs_prs1',
  'hlth_rs_prs2',
  'hlth_rs_prsrg',
  'namq_10_gdp',
  'prc_hicp_ct',
  'sts_inpr_m',
];

async function* streamOf(...chunks: string[]): AsyncGenerator<string> {
  yield* chunks;
}

/** `text` in chunks of `size` characters. */
function chunksOf(text: string, size: number): string[] {
  const chunks: string[] = [];
  for (let at = 0; at < text.length; at += size) chunks.push(text.slice(at, at + size));
  return chunks;
}

function build(metabase = METABASE, codelists = CODELISTS): Promise<DimensionValueIndex> {
  return buildDimensionValueIndex(streamOf(metabase), streamOf(codelists));
}

/** `CODELISTS` with the English name of one code replaced; throws when the name is absent. */
function renamed(name: string, replacement: string): string {
  const element = `<c:Name xml:lang="en">${name}</c:Name>`;
  expect(CODELISTS).toContain(element);
  return CODELISTS.replace(element, replacement);
}

/** The datasets with a value whose label carries `word` at a word start, as search folds it. */
function datasetsWith(index: DimensionValueIndex, word: string): string[] {
  const flags = index.labelsAtWordStart(foldSearchText(word));
  if (!flags) return [];
  return DATASETS.filter((code) => index.hasValue(index.datasetOf(code) as number, flags));
}

/** The values of `dataset` whose label carries any of `words` at a word start. */
function valuesWith(index: DimensionValueIndex, dataset: string, ...words: string[]) {
  const flagSets = words.flatMap((word) => index.labelsAtWordStart(foldSearchText(word)) ?? []);
  return index.valuesMarked(index.datasetOf(dataset) as number, flagSets).values;
}

/** Everything the index answers for a set of words, to compare two builds. */
function answers(index: DimensionValueIndex) {
  const words = [
    'pharmacists',
    'physicians',
    'surgeons',
    'poland',
    'essex',
    'kitchen',
    '&',
    'café',
  ];
  return {
    size: index.size,
    values: DATASETS.map((dataset) => valuesWith(index, dataset, ...words)),
  };
}

describe('buildDimensionValueIndex', () => {
  it('lists every non-time value of each dataset, labelled by its first English name', async () => {
    const index = await build();
    // 24 (dimension, code) pairs; "Pharmacists" and "Physiotherapists" each label two of them.
    expect(index.size).toEqual({ datasets: 9, labels: 22, values: 24 });
    expect(valuesWith(index, 'hlth_rs_prs2', 'pharmacists', 'physiotherapists', 'poland')).toEqual([
      { dimension: 'geo', code: 'PL', label: 'Poland' },
      { dimension: 'med_spec', code: 'PHARM', label: 'Pharmacists' },
      { dimension: 'med_spec', code: 'PHYSIO', label: 'Physiotherapists' },
    ]);
    // German and French names, a codelist's own name, and annotation text label nothing.
    for (const word of ['polen', 'pologne', 'medical', 'speciality', 'guidelines']) {
      expect(index.labelsAtWordStart(word)).toBeUndefined();
    }
  });

  it('keeps the first of two English names a code carries', async () => {
    const index = await build(
      METABASE,
      renamed(
        'Pharmacists',
        '<c:Name xml:lang="en">Pharmacists</c:Name><c:Name xml:lang="en">Chemists</c:Name>',
      ),
    );
    expect(index.labelsAtWordStart('chemists')).toBeUndefined();
    expect(datasetsWith(index, 'pharmacists')).toEqual([
      'hlth_rs_grd',
      'hlth_rs_grd2',
      'hlth_rs_prs1',
      'hlth_rs_prs2',
      'hlth_rs_prsrg',
    ]);
  });

  it('leaves the time dimension out, and a dataset that lists only time', async () => {
    const timeCodelist =
      '<s:Codelist agencyID="ESTAT" id="TIME" version="1.0"><c:Name xml:lang="en">Time</c:Name><s:Code id="2025"><c:Name xml:lang="en">Year 2025</c:Name></s:Code></s:Codelist>';
    const index = await build(
      `${METABASE}only_time\ttime\t2025\n`,
      CODELISTS.replace('<s:Codelists>', `<s:Codelists>${timeCodelist}`),
    );
    expect(index.size).toEqual({ datasets: 9, labels: 22, values: 24 });
    expect(index.labelsAtWordStart('year')).toBeUndefined();
    expect(index.datasetOf('only_time')).toBeUndefined();
  });

  it('shares a value listed under several datasets, across dimensions with one label', async () => {
    const index = await build();
    // med_spec=PHARM in two datasets, isco08=OC2262 in three: Eurostat's own search lists these five.
    expect(datasetsWith(index, 'pharmacists')).toEqual([
      'hlth_rs_grd',
      'hlth_rs_grd2',
      'hlth_rs_prs1',
      'hlth_rs_prs2',
      'hlth_rs_prsrg',
    ]);
    expect(valuesWith(index, 'hlth_rs_prs1', 'pharmacists')).toEqual([
      { dimension: 'isco08', code: 'OC2262', label: 'Pharmacists' },
    ]);
    expect(datasetsWith(index, 'poland')).toEqual([
      'hlth_rs_prs2',
      'namq_10_gdp',
      'prc_hicp_ct',
      'sts_inpr_m',
    ]);
    expect(index.datasetOf('DS-045409')).toBeUndefined();
  });

  it('keeps a value whose codelist lacks its code, or that has no codelist, unlabelled', async () => {
    const withoutLicensed = CODELISTS.replace(/<s:Code id="LIC"[\s\S]*?<\/s:Code>/, '');
    expect(withoutLicensed).not.toContain('id="LIC"');
    const index = await build(`${METABASE}hlth_rs_prs2\tno_codelist\tX\n`, withoutLicensed);
    expect(index.size).toEqual({ datasets: 9, labels: 21, values: 25 });
    expect(index.labelsAtWordStart('licensed')).toBeUndefined();
    expect(valuesWith(index, 'hlth_rs_prs2', 'practising')).toEqual([
      { dimension: 'wstatus', code: 'PRACT', label: 'Practising' },
    ]);
  });

  it('decodes entities and character references in names and identifiers', async () => {
    const codelists = renamed(
      'Physicians',
      '<c:Name xml:lang="en">Physicians &amp; surgeons, Caf&#233; &lt;x&gt;</c:Name>',
    ).replace('<s:Code id="NR"', '<s:Code id="N&#x52;"');
    const index = await build(METABASE, codelists);
    expect(valuesWith(index, 'hlth_rs_prs2', 'surgeons', 'number')).toEqual([
      { dimension: 'med_spec', code: 'PHYS', label: 'Physicians & surgeons, Café <x>' },
      { dimension: 'unit', code: 'NR', label: 'Number' },
    ]);
    expect(index.labelsAtWordStart('cafe')).toBeDefined();
  });

  it('reads the same index however the streams are cut', async () => {
    const codelists = renamed(
      'Physicians',
      '<c:Name xml:lang="en">Physicians &amp; surgeons, Caf&#233;</c:Name>',
    );
    const expected = answers(await build(METABASE, codelists));
    expect(expected.values[4]).toContainEqual({
      dimension: 'med_spec',
      code: 'PHYS',
      label: 'Physicians & surgeons, Café',
    });

    // Every cut through a metabase line's code, and from a code's English name tag, through
    // its entity and character reference, to the code's closing tag.
    const line = 'hlth_rs_prs2\tmed_spec\tPHARM\n';
    const lineAt = METABASE.indexOf(line);
    const elementAt = codelists.indexOf('<c:Name xml:lang="en">Physicians &amp;');
    const element = codelists.slice(elementAt, codelists.indexOf('</s:Code>', elementAt) + 9);
    expect(lineAt).toBeGreaterThan(0);
    expect(elementAt).toBeGreaterThan(0);
    expect(element).toMatch(/&#233;<\/c:Name>.*<\/s:Code>$/);
    for (let cut = lineAt; cut <= lineAt + line.length; cut++) {
      const index = await buildDimensionValueIndex(
        streamOf(METABASE.slice(0, cut), METABASE.slice(cut)),
        streamOf(codelists),
      );
      expect(answers(index)).toEqual(expected);
    }
    for (let cut = elementAt; cut <= elementAt + element.length; cut++) {
      const index = await buildDimensionValueIndex(
        streamOf(METABASE),
        streamOf(codelists.slice(0, cut), codelists.slice(cut)),
      );
      expect(answers(index)).toEqual(expected);
    }
    // Chunks too small to hold a closing tag, and chunks that hold several.
    for (const size of [1, 7, 64, 1000]) {
      const index = await buildDimensionValueIndex(
        streamOf(...chunksOf(METABASE, size)),
        streamOf(...chunksOf(codelists, size)),
      );
      expect(answers(index)).toEqual(expected);
    }
  });

  it('reads CRLF line endings and skips blank lines', async () => {
    const crlf = `${METABASE.replaceAll('\n', '\r\n')}\r\n\n`;
    expect(answers(await build(crlf))).toEqual(answers(await build()));
  });

  it.each([
    ['a line with two fields', 'hlth_rs_prs2\tmed_spec\n', /Metabase line 41 is not a dataset/],
    ['a line with four fields', 'hlth_rs_prs2\tmed_spec\tPHARM\tx\n', /Metabase line 41 /],
    ['a line cut short', 'hlth_rs_prs2\tmed_sp', /Metabase line 41 /],
    ['a line with an empty dataset', '\tmed_spec\tPHARM\n', /Metabase line 41 /],
  ])('rejects a metabase with %s', async (_name, tail, message) => {
    await expect(build(`${METABASE}${tail}`)).rejects.toThrow(message);
  });

  it('rejects a metabase that lists no dataset', async () => {
    await expect(build('')).rejects.toThrow('The metabase listed no dataset dimension values');
    await expect(build('only_time\ttime\t2025\n')).rejects.toThrow(
      'The metabase listed no dataset dimension values',
    );
  });

  it('rejects a codelist dump cut short, inside a code or right after one', async () => {
    const lastCode = CODELISTS.lastIndexOf('</s:Code>') + '</s:Code>'.length;
    for (const cut of [Math.floor(CODELISTS.length / 2), lastCode, CODELISTS.length - 2]) {
      await expect(build(METABASE, CODELISTS.slice(0, cut))).rejects.toThrow(
        'The codelist dump ended before its root element closed',
      );
    }
    await expect(build(METABASE, '<html><body>Service unavailable</body></html>')).rejects.toThrow(
      'The codelist dump ended before its root element closed',
    );
  });

  it('rejects codelists that label none of the metabase codes', async () => {
    const unrelated = CODELISTS.replace(/<s:Codelist [\s\S]*<\/s:Codelist>/, (lists) =>
      lists.slice(0, lists.indexOf('</s:Codelist>') + '</s:Codelist>'.length),
    );
    expect(unrelated).toContain('id="OGA_NRH"');
    expect(unrelated).not.toContain('id="MED_SPEC"');
    await expect(build(METABASE, unrelated)).rejects.toThrow(
      'The codelists labelled none of the metabase codes',
    );
  });

  it('passes on a stream that fails mid-transfer', async () => {
    async function* failing(): AsyncGenerator<string> {
      yield CODELISTS.slice(0, 1000);
      throw new TypeError('unexpected end of file');
    }
    await expect(buildDimensionValueIndex(streamOf(METABASE), failing())).rejects.toThrow(
      'unexpected end of file',
    );
  });
});

describe('labelsAtWordStart', () => {
  it('matches a word only where it begins a word of the folded label', async () => {
    const index = await build();
    // "sex" sits inside "Essex", "harmacists" inside "Pharmacists".
    expect(index.labelsAtWordStart('sex')).toBeUndefined();
    expect(index.labelsAtWordStart('harmacists')).toBeUndefined();
    expect(datasetsWith(index, 'essex')).toEqual(['aact_eaa01_r_h']);
    // A prefix of a word matches: the singular finds the plural.
    expect(datasetsWith(index, 'pharmacist')).toHaveLength(5);
    // "adjusted" first occurs inside "Unadjusted", then at a word start in the same label.
    expect(valuesWith(index, 'namq_10_gdp', 'adjusted')).toEqual([
      {
        dimension: 's_adj',
        code: 'NSA',
        label: 'Unadjusted data (i.e. neither seasonally adjusted nor calendar adjusted data)',
      },
    ]);
    // A word after punctuation starts a word.
    expect(valuesWith(index, 'aact_eaa01_r_h', 'nuts')).toHaveLength(2);
  });

  it('reads labels folded the way catalogue text is, and returns them as published', async () => {
    const index = await build();
    // Folding lowercases and drops the space beside "(": "product (GDP)" reads "product(gdp)".
    expect(foldSearchText('Product (GDP)')).toBe('product(gdp)');
    const pcGdp = {
      dimension: 'unit',
      code: 'PC_GDP',
      label: 'Percentage of gross domestic product (GDP)',
    };
    expect(valuesWith(index, 'namq_10_gdp', 'GDP')).toEqual([pcGdp]);
    expect(valuesWith(index, 'namq_10_gdp', 'product(gdp)')).toEqual([pcGdp]);
    expect(valuesWith(index, 'sts_inpr_m', 'Index,2015=100')).toEqual([
      { dimension: 'unit', code: 'I15', label: 'Index, 2015=100' },
    ]);
  });

  it('tells a value carrying every word from words spread over several values', async () => {
    const index = await build();
    const flags = ['kitchen', 'furniture'].map((word) => index.labelsAtWordStart(word));
    expect(flags.every((flag) => flag !== undefined)).toBe(true);
    const marks = flags as Uint8Array[];
    const stsInprM = index.datasetOf('sts_inpr_m') as number;
    const prcHicpCt = index.datasetOf('prc_hicp_ct') as number;
    // nace_r2=C3102 "Manufacture of kitchen furniture" carries both words.
    expect(index.hasValueMarkedByAll(stsInprM, marks)).toBe(true);
    // prc_hicp_ct has "kitchen" and "furniture" only in separate coicop18 values.
    expect(marks.every((flag) => index.hasValue(prcHicpCt, flag))).toBe(true);
    expect(index.hasValueMarkedByAll(prcHicpCt, marks)).toBe(false);
    expect(index.valuesMarked(prcHicpCt, marks).values.map(({ code }) => code)).toEqual([
      'CP05111',
      'CP05311',
      'CP05403',
    ]);
  });

  it('lists the values carrying the most of the words first, then in metabase order', async () => {
    const index = await build();
    const marks = ['kitchen', 'furniture'].map((word) => index.labelsAtWordStart(word));
    const stsInprM = index.datasetOf('sts_inpr_m') as number;
    // The metabase lists C31 and C3101 ("furniture" alone) before C3102 ("kitchen furniture").
    expect(
      index.valuesMarked(stsInprM, marks as Uint8Array[]).values.map(({ code }) => code),
    ).toEqual(['C3102', 'C31', 'C3101']);
  });

  it('reports which needed flag sets match any value of a dataset in one bitmask pass (#123)', async () => {
    const index = await build(`${METABASE}only_unlabelled\tno_codelist\tX\n`, CODELISTS);
    const flagSets = ['pharmacists', 'poland', 'kitchen', 'furniture', 'zqxw'].map((word) =>
      index.labelsAtWordStart(word),
    );
    expect(flagSets[4]).toBeUndefined();

    const prs2 = index.datasetOf('hlth_rs_prs2') as number;
    const hicp = index.datasetOf('prc_hicp_ct') as number;
    const grd2 = index.datasetOf('hlth_rs_grd2') as number;
    const unlabelled = index.datasetOf('only_unlabelled') as number;

    // hlth_rs_prs2 has pharmacists (bit 0) and poland (bit 1), neither kitchen nor furniture.
    expect(index.matchedMask(prs2, flagSets, 0b11111)).toBe(0b00011);
    // Bits outside needMask are never checked or returned.
    expect(index.matchedMask(prs2, flagSets, 0b00001)).toBe(0b00001);
    expect(index.matchedMask(prs2, flagSets, 0b01100)).toBe(0);
    expect(index.matchedMask(prs2, flagSets, 0)).toBe(0);

    // prc_hicp_ct matches poland (bit 1), kitchen (bit 2), and furniture (bit 3) across separate values.
    expect(index.matchedMask(hicp, flagSets, 0b11111)).toBe(0b01110);
    expect(index.matchedMask(hicp, flagSets, 0b01100)).toBe(0b01100);

    // hlth_rs_grd2 has pharmacists (bit 0) only.
    expect(index.matchedMask(grd2, flagSets, 0b11111)).toBe(0b00001);

    // A dataset whose values all lack English labels matches nothing.
    expect(index.matchedMask(unlabelled, flagSets, 0b11111)).toBe(0);
  });
});

describe('fetchDimensionValueIndex', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubDownloads(metabase: Uint8Array, codelists: Uint8Array): string[] {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        urls.push(url);
        return new Response(url.includes('metabase') ? metabase : codelists);
      }),
    );
    return urls;
  }

  it('downloads the metabase, then the codelist dump, and builds from the decoded gzip', async () => {
    const urls = stubDownloads(gzipSync(METABASE), gzipSync(CODELISTS));
    const index = await fetchDimensionValueIndex(
      requestContextService.createRequestContext({ operation: 'test' }),
    );
    expect(answers(index)).toEqual(answers(await build()));
    expect(urls).toEqual([
      expect.stringMatching(/\/catalogue\/metabase\.txt\.gz$/),
      expect.stringMatching(/\/sdmx\/2\.1\/codelist\/ESTAT\/all\/latest\?compressed=true$/),
    ]);
  });

  it('keeps a multi-byte character whole when the decoded text splits it', async () => {
    // Stored (level 0) gzip fed two bytes at a time decodes at most two bytes per chunk, so
    // the three-byte "’" always spans two chunks.
    const codelists = renamed('Physicians', '<c:Name xml:lang="en">Physicians’ café</c:Name>');
    const compressed = gzipSync(codelists, { level: 0 });
    let at = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at >= compressed.length) return controller.close();
        controller.enqueue(compressed.subarray(at, at + 2));
        at += 2;
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) =>
        String(input).includes('metabase') ? new Response(gzipSync(METABASE)) : new Response(body),
      ),
    );
    const index = await fetchDimensionValueIndex(
      requestContextService.createRequestContext({ operation: 'test' }),
    );
    expect(valuesWith(index, 'hlth_rs_prs2', 'physicians')).toEqual([
      { dimension: 'med_spec', code: 'PHYS', label: 'Physicians’ café' },
    ]);
  });

  it('rejects a gzip body cut short', async () => {
    const codelists = gzipSync(CODELISTS);
    stubDownloads(gzipSync(METABASE), codelists.subarray(0, codelists.length - 20));
    await expect(
      fetchDimensionValueIndex(requestContextService.createRequestContext({ operation: 'test' })),
    ).rejects.toThrow();
  });

  /**
   * The index loads in the background, so the download tool's per-call time budget
   * (`EUROSTAT_BULK_TIMEOUT_MS`) must not bound it: each of its two downloads has a fixed
   * two minutes (#108).
   */
  describe('its own bound, whatever EUROSTAT_BULK_TIMEOUT_MS is (#108)', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    /**
     * Answer the metabase after `metabaseDelayMs` (never, when undefined), honoring the
     * abort, and the codelist dump at once.
     */
    function stubSlowMetabase(metabaseDelayMs: number | undefined): void {
      vi.useFakeTimers();
      vi.spyOn(serverConfig, 'getServerConfig').mockReturnValue({
        ...serverConfig.getServerConfig(),
        bulkTimeoutMs: 1_000,
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(
          (input: string | URL | Request, init?: RequestInit) =>
            new Promise<Response>((resolve, reject) => {
              const url = input instanceof Request ? input.url : String(input);
              if (!url.includes('metabase')) return resolve(new Response(gzipSync(CODELISTS)));
              const timer =
                metabaseDelayMs === undefined
                  ? undefined
                  : setTimeout(() => resolve(new Response(gzipSync(METABASE))), metabaseDelayMs);
              init?.signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  reject(init.signal?.reason);
                },
                { once: true },
              );
            }),
        ),
      );
    }

    it('still builds from a metabase that answers 5 s in, past a 1 s EUROSTAT_BULK_TIMEOUT_MS', async () => {
      stubSlowMetabase(5_000);
      const pending = fetchDimensionValueIndex(
        requestContextService.createRequestContext({ operation: 'test' }),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(answers(await pending)).toEqual(answers(await build()));
    });

    it('gives up on a metabase that never answers at 120 s, not before', async () => {
      stubSlowMetabase(undefined);
      let outcome: unknown;
      const pending = fetchDimensionValueIndex(
        requestContextService.createRequestContext({ operation: 'test' }),
      ).then(
        () => {
          outcome = 'resolved';
        },
        (err: unknown) => {
          outcome = err;
        },
      );
      await vi.advanceTimersByTimeAsync(119_999);
      expect(outcome).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toMatch(/timed out|timeout/i);
    });
  });
});

/**
 * Word-start matching scans text with a caller's word: the timing below grows the scanned
 * text by doubling, with a word found at every repetition but never at a word start, so each
 * scanner walks every occurrence.
 */
describe('word-start matching timing', () => {
  /** The least thread CPU ms per call of `run`, over five batches of `batch` calls. */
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

  /** Thread CPU per call grows no faster than linearly with size, checked at every doubling. */
  function expectLinear(timeAt: (size: number) => number, sizes: readonly number[]): void {
    const first = sizes[0] as number;
    const base = Math.max(timeAt(first), 0.001);
    for (const size of sizes.slice(1)) {
      const ms = timeAt(size);
      expect(ms / base, `${size} characters`).toBeLessThan(4 * (size / first));
      expect(ms, `${size} characters`).toBeLessThan(50);
    }
  }

  /** One label of `text`, listed by one dataset. */
  async function indexOfLabel(text: string): Promise<DimensionValueIndex> {
    return buildDimensionValueIndex(
      streamOf('ds\tdim\tCODE\n'),
      streamOf(
        `<m:Structure><s:Codelists><s:Codelist id="DIM"><s:Code id="CODE"><c:Name xml:lang="en">x${text}y</c:Name></s:Code></s:Codelist></s:Codelists></m:Structure>`,
      ),
    );
  }

  const BELOW_SLOW_MODE = [5_000, 10_000, 20_000, 40_000, 80_000];
  const FULL_SPAN = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
  const shapes: Array<[string, (n: number) => string, string, readonly number[]]> = [
    [
      'a section mark, a digit, a blank and a letter',
      (n) => `${'§1 x'.repeat(n / 4)}\ny`,
      ' x',
      BELOW_SLOW_MODE,
    ],
    ['blanks and line breaks', (n) => '  \r\n'.repeat(n / 4), ' \r\n x', BELOW_SLOW_MODE],
    ['a long digit run', (n) => '1'.repeat(n), '11', FULL_SPAN],
  ];

  it.each(shapes)(
    'stays linear over %s',
    async (_name, make, word, sizes) => {
      const texts = new Map(sizes.map((size) => [size, `x${make(size)}`]));
      const batchOf = (size: number) => Math.max(1, Math.round(320_000 / size));
      expect(occursAtWordStart(texts.get(sizes[0] as number) as string, word)).toBe(false);
      expectLinear(
        (size) =>
          cpuMsPerCall(() => occursAtWordStart(texts.get(size) as string, word), batchOf(size)),
        sizes,
      );
      expectLinear(
        (size) => cpuMsPerCall(() => foldSearchText(texts.get(size) as string), batchOf(size)),
        sizes,
      );
      const indexes = new Map<number, DimensionValueIndex>();
      for (const size of sizes) indexes.set(size, await indexOfLabel(make(size)));
      const folded = foldSearchText(word);
      expectLinear(
        (size) => cpuMsPerCall(() => indexes.get(size)?.labelsAtWordStart(folded), batchOf(size)),
        sizes,
      );
    },
    0,
  );
});

describe('singularsOf (#128)', () => {
  it.each<[string, string[]]>([
    ['homicides', ['homicide']],
    ['thefts', ['theft']],
    ['deaths', ['death']],
    ['rates', ['rate']],
    ['seekers', ['seeker']],
    ['strikes', ['strike']],
    ['politics', ['politic']],
    ['cafes', ['cafe']],
    ['bankruptcies', ['bankruptcy']],
    ['burglaries', ['burglary']],
    ['robberies', ['robbery']],
    ['vacancies', ['vacancy']],
    ['rabies', ['raby']],
    // Strict -es suffixes (-sses, -xes, -shes, -zzes) drop -es directly without bogus -e stems.
    ['classes', ['class']],
    ['glasses', ['glass']],
    ['grasses', ['grass']],
    ['messes', ['mess']],
    ['indexes', ['index']],
    ['taxes', ['tax']],
    ['boxes', ['box']],
    ['mixes', ['mix']],
    ['annexes', ['annex']],
    ['wishes', ['wish']],
    ['fishes', ['fish']],
    ['buzzes', ['buzz']],
    // -ches keeps both -che and -ch singulars (niches -> niche, branches -> branch).
    ['matches', ['matche', 'match']],
    ['branches', ['branche', 'branch']],
    ['niches', ['niche', 'nich']],
    // Explicit single-s/z -es English nouns and double-z quizzes.
    ['buses', ['bus']],
    ['gases', ['gas']],
    ['biogases', ['biogas']],
    ['viruses', ['virus']],
    ['statuses', ['status']],
    ['censuses', ['census']],
    ['bonuses', ['bonus']],
    ['focuses', ['focus']],
    ['campuses', ['campus']],
    ['atlases', ['atlas']],
    ['canvases', ['canvas']],
    ['biases', ['bias']],
    ['pluses', ['plus']],
    ['surpluses', ['surplus']],
    ['apparatuses', ['apparatus']],
    ['sinuses', ['sinus']],
    ['fetuses', ['fetus']],
    ['geniuses', ['genius']],
    ['nexuses', ['nexus']],
    ['circuses', ['circus']],
    ['octopuses', ['octopus']],
    ['quizzes', ['quiz']],
    ['pancreases', ['pancreas']],
    ['pelvises', ['pelvis']],
    ['uteruses', ['uterus']],
    ['oesophaguses', ['oesophagus']],
    ['bronchuses', ['bronchus']],
    ['nucleuses', ['nucleus']],
    ['citruses', ['citrus']],
    ['lenses', ['lens']],
    // Greek/Latin -ses -> -sis plurals; theses blocks the pronoun "these".
    ['analyses', ['analysis', 'analyse']],
    ['diagnoses', ['diagnosis', 'diagnose']],
    ['theses', ['thesis']],
    ['syntheses', ['synthese', 'synthesis']],
    ['crises', ['crise', 'crisis']],
    ['hypotheses', ['hypothese', 'hypothesis']],
    ['emphases', ['emphase', 'emphasis']],
    ['parentheses', ['parenthese', 'parenthesis']],
    ['oases', ['oase', 'oasis']],
    ['scleroses', ['sclerose', 'sclerosis']],
    ['tuberculoses', ['tuberculose', 'tuberculosis']],
    ['bases', ['base', 'basis']],
    // Single-s/z -ses/-zes do NOT strip -es (blocking bas, los, sens, gaz, graz, siz, diseas).
    ['diseases', ['disease', 'diseasis']],
    ['loses', ['lose', 'losis']],
    ['senses', ['sense', 'sensis']],
    ['gazes', ['gaze']],
    ['grazes', ['graze']],
    ['sizes', ['size']],
    // -oes -> -o for length >= 5, excluding -oe nouns (shoes, canoes, oboes).
    ['cargoes', ['cargo']],
    ['zeroes', ['zero']],
    ['tomatoes', ['tomato']],
    ['potatoes', ['potato']],
    ['embargoes', ['embargo']],
    ['vetoes', ['veto']],
    ['heroes', ['hero']],
    ['volcanoes', ['volcano']],
    ['echoes', ['echo']],
    ['mosquitoes', ['mosquito']],
    ['shoes', ['shoe']],
    ['horseshoes', ['horseshoe']],
    ['canoes', ['canoe']],
    ['oboes', ['oboe']],
    // 4-letter -ses/-xes/-oes drop only s so minimum singular length stays 3 (blocking uses -> us, toes -> to).
    ['uses', ['use']],
    ['axes', ['axe']],
    ['toes', ['toe']],
    ['foes', ['foe']],
    ['hoes', ['hoe']],
    ['woes', ['woe']],
  ])('singularizes eligible token "%s" to %j', (token, expected) => {
    expect(singularsOf(token)).toEqual(expected);
  });

  it.each([
    '',
    's',
    'us',
    'as',
    'gas',
    'bus',
    'tax',
    'class',
    'gross',
    'business',
    'status',
    'virus',
    'surplus',
    'analysis',
    'crisis',
    'basis',
    'homicide',
    'burglary',
    'gdp',
    'ds-045409',
    'rev.2',
    'r&d',
    'gdp2s',
    'a_b_s',
    'straße',
    'CAPS',
    'cafés',
  ])('returns no singular for ineligible token "%s"', (token) => {
    expect(singularsOf(token)).toEqual([]);
  });
});

describe('occursAsWholeWord (#128)', () => {
  it('matches only when neither side is a Unicode letter or digit', () => {
    expect(occursAsWholeWord('homicide', 'homicide')).toBe(true);
    expect(occursAsWholeWord('intentional homicide offences', 'homicide')).toBe(true);
    expect(occursAsWholeWord('death due to homicide, assault', 'homicide')).toBe(true);
    expect(occursAsWholeWord('crim_homicide_a', 'homicide')).toBe(true);
    expect(occursAsWholeWord('product(gdp)', 'gdp')).toBe(true);
    expect(occursAsWholeWord('political politics', 'politic')).toBe(false);
    expect(occursAsWholeWord('prehomicide', 'homicide')).toBe(false);
    expect(occursAsWholeWord('homicide2', 'homicide')).toBe(false);
    expect(occursAsWholeWord('2homicide', 'homicide')).toBe(false);
    expect(occursAsWholeWord('caféhomicide', 'homicide')).toBe(false);
    expect(occursAsWholeWord('homicideé', 'homicide')).toBe(false);
    expect(occursAsWholeWord('any text', '')).toBe(false);
  });

  it('finds a later whole-word occurrence after earlier partial occurrences', () => {
    expect(occursAsWholeWord('political politic', 'politic')).toBe(true);
    expect(occursAsWholeWord('prehomicide homicide', 'homicide')).toBe(true);
    expect(occursAsWholeWord('xa a a ', 'a a')).toBe(true);
  });
});

describe('labelsAsWholeWord (#128)', () => {
  it('matches labels only on whole-word boundaries, excluding prefixes and suffixes', async () => {
    const index = await buildDimensionValueIndex(
      streamOf(
        [
          'crim_gen\ticcs\tICCS0501',
          'crim_gen\ticcs\tICCS0401',
          'crim_gen\ticcs\tPOL1',
          'crim_gen\ticcs\tPOL2',
          'crim_gen\ticcs\tPHARM',
          'crim_gen\ticcs\tESSEX',
        ].join('\n'),
      ),
      streamOf(
        [
          '<m:Structure><s:Codelists><s:Codelist id="ICCS">',
          '<s:Code id="ICCS0501"><c:Name xml:lang="en">Burglary</c:Name></s:Code>',
          '<s:Code id="ICCS0401"><c:Name xml:lang="en">Robbery</c:Name></s:Code>',
          '<s:Code id="POL1"><c:Name xml:lang="en">Political activity</c:Name></s:Code>',
          '<s:Code id="POL2"><c:Name xml:lang="en">Political and politic action</c:Name></s:Code>',
          '<s:Code id="PHARM"><c:Name xml:lang="en">Pharmacists</c:Name></s:Code>',
          '<s:Code id="ESSEX"><c:Name xml:lang="en">Essex</c:Name></s:Code>',
          '</s:Codelist></s:Codelists></m:Structure>',
        ].join(''),
      ),
    );
    const ds = index.datasetOf('crim_gen') as number;

    const burglary = index.labelsAsWholeWord('burglary');
    expect(burglary).toBeDefined();
    expect(index.valuesMarked(ds, [burglary as Uint8Array]).values.map((v) => v.code)).toEqual([
      'ICCS0501',
    ]);

    // Unlike labelsAtWordStart, a prefix ("pharmacist" in "Pharmacists") does not match.
    expect(index.labelsAtWordStart('pharmacist')).toBeDefined();
    expect(index.labelsAsWholeWord('pharmacist')).toBeUndefined();
    expect(index.labelsAsWholeWord('sex')).toBeUndefined();
    expect(index.labelsAsWholeWord('')).toBeUndefined();

    // Skips POL1 ("Political") and still marks POL2 where "politic" appears as a whole word.
    const politic = index.labelsAsWholeWord('politic');
    expect(politic).toBeDefined();
    expect(index.valuesMarked(ds, [politic as Uint8Array]).values.map((v) => v.code)).toEqual([
      'POL2',
    ]);
  });

  it('finds a whole word at the start of the next label right after a mismatch run', async () => {
    const index = await buildDimensionValueIndex(
      streamOf('ds\tdim\tA\nds\tdim\tB\n'),
      streamOf(
        '<m:Structure><s:Codelists><s:Codelist id="DIM"><s:Code id="A"><c:Name xml:lang="en">Political</c:Name></s:Code><s:Code id="B"><c:Name xml:lang="en">Politic</c:Name></s:Code></s:Codelist></s:Codelists></m:Structure>',
      ),
    );
    const ds = index.datasetOf('ds') as number;
    const flags = index.labelsAsWholeWord('politic');
    expect(flags).toBeDefined();
    expect(index.valuesMarked(ds, [flags as Uint8Array]).values.map((v) => v.code)).toEqual(['B']);
  });
});

/**
 * Whole-word matching timing: grows scanned text by doubling over paired baseline checks
 * so P/E-core scheduling cannot skew the ratio, verifying linear thread CPU on both
 * `occursAsWholeWord` and `DimensionValueIndex.labelsAsWholeWord`.
 */
describe('whole-word matching timing (#128)', () => {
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

  function expectPairedLinear(timeAt: (size: number) => number, sizes: readonly number[]): void {
    const first = sizes[0] as number;
    for (const size of sizes.slice(1)) {
      let bestRatio = Number.POSITIVE_INFINITY;
      let bestMs = Number.POSITIVE_INFINITY;
      for (let pair = 0; pair < 3; pair++) {
        const base = Math.max(timeAt(first), 0.001);
        const ms = timeAt(size);
        bestMs = Math.min(bestMs, ms);
        bestRatio = Math.min(bestRatio, ms / base);
      }
      expect(bestMs, `${size} characters`).toBeLessThan(50);
      expect(bestRatio, `${size} characters`).toBeLessThan(4 * (size / first));
    }
  }

  async function indexOfLabel(text: string): Promise<DimensionValueIndex> {
    return buildDimensionValueIndex(
      streamOf('ds\tdim\tCODE\n'),
      streamOf(
        `<m:Structure><s:Codelists><s:Codelist id="DIM"><s:Code id="CODE"><c:Name xml:lang="en">x${text}y</c:Name></s:Code></s:Codelist></s:Codelists></m:Structure>`,
      ),
    );
  }

  const BELOW_SLOW_MODE = [5_000, 10_000, 20_000, 40_000, 80_000];
  const FULL_SPAN = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
  const shapes: Array<[string, (n: number) => string, (n: number) => string, readonly number[]]> = [
    [
      'a section mark, a digit, a blank and a letter',
      (n) => `${'§1 x'.repeat(n / 4)}\ny`,
      () => ' x',
      BELOW_SLOW_MODE,
    ],
    ['blanks and line breaks', (n) => '  \r\n'.repeat(n / 4), () => ' \r\n x', BELOW_SLOW_MODE],
    ['a long digit run', (n) => '1'.repeat(n), () => '11', FULL_SPAN],
    [
      'a long letter run with overlapping prefix',
      (n) => 'a'.repeat(n),
      (n) => 'a'.repeat(n / 2),
      FULL_SPAN,
    ],
  ];

  it.each(shapes)(
    'stays linear over %s',
    async (_name, makeText, makeWord, sizes) => {
      const texts = new Map(sizes.map((size) => [size, `x${makeText(size)}y`]));
      const words = new Map(sizes.map((size) => [size, makeWord(size)]));
      const foldedWords = new Map(
        sizes.map((size) => [size, foldSearchText(words.get(size) as string)]),
      );
      const batchOf = (size: number) => Math.max(1, Math.round(320_000 / size));
      expect(
        occursAsWholeWord(
          texts.get(sizes[0] as number) as string,
          words.get(sizes[0] as number) as string,
        ),
      ).toBe(false);
      expectPairedLinear(
        (size) =>
          cpuMsPerCall(
            () => occursAsWholeWord(texts.get(size) as string, words.get(size) as string),
            batchOf(size),
          ),
        sizes,
      );
      const indexes = new Map<number, DimensionValueIndex>();
      for (const size of sizes) indexes.set(size, await indexOfLabel(makeText(size)));
      expect(
        indexes
          .get(sizes[0] as number)
          ?.labelsAsWholeWord(foldedWords.get(sizes[0] as number) as string),
      ).toBeUndefined();
      expectPairedLinear(
        (size) =>
          cpuMsPerCall(
            () => indexes.get(size)?.labelsAsWholeWord(foldedWords.get(size) as string),
            batchOf(size),
          ),
        sizes,
      );
    },
    0,
  );
});

describe('DimensionValueIndex — quote/dash/letter folding (#135) and matchedValues cap (#136)', () => {
  it('matches labels with curly quotes, dashes, and ł/ø/æ/ð/ħ/ı/þ via plain ASCII while returning published labels (#135)', async () => {
    const metabase = [
      'reg_ds\tgeo\tPL71',
      'reg_ds\tgeo\tDK011',
      'reg_ds\tgeo\tITC2',
      'reg_ds\tgeo\tEA21',
      'reg_ds\tgeo\tDE715',
    ].join('\n');
    const codelists = [
      '<m:Structure><s:Codelists><s:Codelist id="GEO">',
      '<s:Code id="PL71"><c:Name xml:lang="en">Łódzkie</c:Name></s:Code>',
      '<s:Code id="DK011"><c:Name xml:lang="en">Byen København</c:Name></s:Code>',
      '<s:Code id="ITC2"><c:Name xml:lang="en">Valle d’Aosta/Vallée d’Aoste</c:Name></s:Code>',
      '<s:Code id="EA21"><c:Name xml:lang="en">Euro area – 21 countries</c:Name></s:Code>',
      '<s:Code id="DE715"><c:Name xml:lang="en">Bergstraße</c:Name></s:Code>',
      '</s:Codelist></s:Codelists></m:Structure>',
    ].join('');
    const index = await buildDimensionValueIndex(streamOf(metabase), streamOf(codelists));
    const ds = index.datasetOf('reg_ds') as number;

    const lodz = index.labelsAtWordStart(foldSearchText('lodzkie'));
    expect(lodz).toBeDefined();
    expect(index.valuesMarked(ds, [lodz as Uint8Array])).toEqual({
      totalCount: 1,
      values: [{ dimension: 'geo', code: 'PL71', label: 'Łódzkie' }],
    });

    const cph = index.labelsAtWordStart(foldSearchText('kobenhavn'));
    expect(cph).toBeDefined();
    expect(index.valuesMarked(ds, [cph as Uint8Array])).toEqual({
      totalCount: 1,
      values: [{ dimension: 'geo', code: 'DK011', label: 'Byen København' }],
    });

    const aosta = index.labelsAtWordStart(foldSearchText("d'aosta"));
    expect(aosta).toBeDefined();
    expect(index.valuesMarked(ds, [aosta as Uint8Array])).toEqual({
      totalCount: 1,
      values: [{ dimension: 'geo', code: 'ITC2', label: 'Valle d’Aosta/Vallée d’Aoste' }],
    });

    // ß remains distinct from ss (#116)
    expect(index.labelsAtWordStart(foldSearchText('bergstrasse'))).toBeUndefined();
    expect(index.labelsAtWordStart(foldSearchText('bergstraße'))).toBeDefined();
  });

  it('caps matchedValues at 10 while rescuing late-index missing words and returning uncapped totalCount (#136)', async () => {
    // Mirrors inn_cis14_bas: index 0 = geo=DE, indices 1..31 = 31 "Manufacture of ..." codes, index 32 = N78 "Employment activities".
    const metabaseLines = ['inn_cis14_bas\tgeo\tDE'];
    const naceCodes: string[] = [];
    for (let i = 1; i <= 31; i++) {
      const code = `C${String(i).padStart(2, '0')}`;
      metabaseLines.push(`inn_cis14_bas\tnace_r2\t${code}`);
      naceCodes.push(
        `<s:Code id="${code}"><c:Name xml:lang="en">Manufacture of item ${i}</c:Name></s:Code>`,
      );
    }
    metabaseLines.push('inn_cis14_bas\tnace_r2\tN78');
    naceCodes.push(
      '<s:Code id="N78"><c:Name xml:lang="en">Employment activities</c:Name></s:Code>',
    );

    const codelists = [
      '<m:Structure><s:Codelists>',
      '<s:Codelist id="GEO"><s:Code id="DE"><c:Name xml:lang="en">Germany</c:Name></s:Code></s:Codelist>',
      `<s:Codelist id="NACE_R2">${naceCodes.join('')}</s:Codelist>`,
      '</s:Codelists></m:Structure>',
    ].join('');

    const index = await buildDimensionValueIndex(
      streamOf(metabaseLines.join('\n')),
      streamOf(codelists),
    );
    const ds = index.datasetOf('inn_cis14_bas') as number;
    const marks = ['manufacture', 'employment', 'germany'].map(
      (w) => index.labelsAtWordStart(w) as Uint8Array,
    );
    const result = index.valuesMarked(ds, marks);
    expect(result.totalCount).toBe(33);
    expect(result.values).toHaveLength(10);
    // Preserves original index order: [0..8, 32] -> DE, C01..C08, N78.
    expect(result.values.map((v) => v.code)).toEqual([
      'DE',
      'C01',
      'C02',
      'C03',
      'C04',
      'C05',
      'C06',
      'C07',
      'C08',
      'N78',
    ]);
  });

  it('deduplicates multi-word hits in pass 1 and rescues late words without duplicating (#136)', async () => {
    // Mirrors prc_hicp_aind: idx 0 matches energy+electricity, idx 1 matches prices+energy, idx 2..24 match energy, idx 25 matches france.
    const metabaseLines = ['prc_hicp_aind\tcoicop\tELC_GAS', 'prc_hicp_aind\tcoicop\tAP_NRG'];
    const coicopCodes = [
      '<s:Code id="ELC_GAS"><c:Name xml:lang="en">Electricity, gas, solid fuels and heat energy</c:Name></s:Code>',
      '<s:Code id="AP_NRG"><c:Name xml:lang="en">Administered prices, energy</c:Name></s:Code>',
    ];
    for (let i = 1; i <= 23; i++) {
      const code = `NRG_${String(i).padStart(2, '0')}`;
      metabaseLines.push(`prc_hicp_aind\tcoicop\t${code}`);
      coicopCodes.push(
        `<s:Code id="${code}"><c:Name xml:lang="en">Energy sub-item ${i}</c:Name></s:Code>`,
      );
    }
    metabaseLines.push('prc_hicp_aind\tgeo\tFR');

    const codelists = [
      '<m:Structure><s:Codelists>',
      `<s:Codelist id="COICOP">${coicopCodes.join('')}</s:Codelist>`,
      '<s:Codelist id="GEO"><s:Code id="FR"><c:Name xml:lang="en">France</c:Name></s:Code></s:Codelist>',
      '</s:Codelists></m:Structure>',
    ].join('');

    const index = await buildDimensionValueIndex(
      streamOf(metabaseLines.join('\n')),
      streamOf(codelists),
    );
    const ds = index.datasetOf('prc_hicp_aind') as number;
    const marks = ['energy', 'prices', 'electricity', 'france'].map(
      (w) => index.labelsAtWordStart(w) as Uint8Array,
    );
    const result = index.valuesMarked(ds, marks);
    expect(result.totalCount).toBe(26);
    expect(result.values).toHaveLength(10);
    // Pass 1 selects {0, 1, 25} (3 slots covering all 4 words), pass 2 fills {2..8}, emitted in order.
    expect(result.values.map((v) => v.code)).toEqual([
      'ELC_GAS',
      'AP_NRG',
      'NRG_01',
      'NRG_02',
      'NRG_03',
      'NRG_04',
      'NRG_05',
      'NRG_06',
      'NRG_07',
      'FR',
    ]);
  });

  it('keeps at least one value per word up to 10 missing words and respects exact 10/11/0 boundaries (#136)', async () => {
    const metabaseLines: string[] = [];
    const codes: string[] = [];
    // 10 distinct words, each repeated 3 times (30 values total), interleaved so word 10 starts at idx 27.
    for (let w = 0; w < 10; w++) {
      for (let k = 0; k < 3; k++) {
        const code = `W${w}_${k}`;
        metabaseLines.push(`ten_words\tdim\t${code}`);
        codes.push(
          `<s:Code id="${code}"><c:Name xml:lang="en">Word${w} label ${k}</c:Name></s:Code>`,
        );
      }
    }
    // Boundary datasets: 10 matching values (uncut) and 11 matching values (cut).
    for (let i = 0; i < 10; i++) {
      const code = `B${i}`;
      metabaseLines.push(`exact_ten\tdim\t${code}`);
      metabaseLines.push(`eleven\tdim\t${code}`);
      codes.push(`<s:Code id="${code}"><c:Name xml:lang="en">Bound item ${i}</c:Name></s:Code>`);
    }
    metabaseLines.push('eleven\tdim\tB10');
    codes.push('<s:Code id="B10"><c:Name xml:lang="en">Bound item 10</c:Name></s:Code>');

    const codelists = `<m:Structure><s:Codelists><s:Codelist id="DIM">${codes.join('')}</s:Codelist></s:Codelists></m:Structure>`;
    const index = await buildDimensionValueIndex(
      streamOf(metabaseLines.join('\n')),
      streamOf(codelists),
    );

    const tenMarks = Array.from(
      { length: 10 },
      (_, w) => index.labelsAtWordStart(`word${w}`) as Uint8Array,
    );
    const tenRes = index.valuesMarked(index.datasetOf('ten_words') as number, tenMarks);
    expect(tenRes.totalCount).toBe(30);
    expect(tenRes.values.map((v) => v.code)).toEqual([
      'W0_0',
      'W1_0',
      'W2_0',
      'W3_0',
      'W4_0',
      'W5_0',
      'W6_0',
      'W7_0',
      'W8_0',
      'W9_0',
    ]);

    const boundMark = index.labelsAtWordStart('bound') as Uint8Array;
    expect(index.valuesMarked(index.datasetOf('exact_ten') as number, [boundMark])).toMatchObject({
      totalCount: 10,
      values: expect.arrayContaining([
        expect.objectContaining({ code: 'B0' }),
        expect.objectContaining({ code: 'B9' }),
      ]),
    });
    expect(
      index.valuesMarked(index.datasetOf('exact_ten') as number, [boundMark]).values,
    ).toHaveLength(10);

    const elevenRes = index.valuesMarked(index.datasetOf('eleven') as number, [boundMark]);
    expect(elevenRes.totalCount).toBe(11);
    expect(elevenRes.values).toHaveLength(10);
    expect(elevenRes.values.at(-1)?.code).toBe('B9');

    // Empty flagSets returns 0.
    expect(index.valuesMarked(index.datasetOf('exact_ten') as number, [])).toEqual({
      totalCount: 0,
      values: [],
    });
  });
});
