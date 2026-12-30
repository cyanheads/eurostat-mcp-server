/**
 * @fileoverview Tests for the eurostat_get_dataset_info tool.
 * @module tests/tools/eurostat-get-dataset-info.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurostatGetDatasetInfo } from '@/mcp-server/tools/definitions/eurostat-get-dataset-info.tool.js';
import {
  LEVELED_CONSTRAINT_XML,
  LEVELED_DATAFLOW_XML,
} from '../fixtures/dimension-values/classification-levels.js';
import {
  dataflowWith,
  HICP_MANR_DESCRIPTION_XML,
  HICP_MANR_NOTES_XML,
  UNE_FOOTNOTE_XML,
} from '../fixtures/eurostat-sdmx-descriptions.js';
import {
  GDP_DOI_ANNOTATION,
  SDMX_CONSTRAINT_XML,
  SDMX_DATAFLOW_XML,
} from '../fixtures/eurostat-sdmx-metadata.js';

// Only the accessor is replaced, so a test can hand the tool the real service class.
vi.mock('@/services/eurostat-data/eurostat-data-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/eurostat-data/eurostat-data-service.js')>()),
  getEurostatDataService: vi.fn(),
}));

import {
  EurostatDataService,
  getEurostatDataService,
} from '@/services/eurostat-data/eurostat-data-service.js';

const mockMeta = {
  code: 'nama_10_gdp',
  label: 'GDP and main components (output, expenditure and income)',
  dimensions: [
    {
      code: 'unit',
      label: 'Unit of measure',
      valuesCount: 12,
      sampleValues: [
        { code: 'CP_MEUR', label: 'Current prices, million euro' },
        { code: 'CLV10_MEUR', label: 'Chain linked volumes (2010), million euro' },
      ],
    },
    {
      code: 'na_item',
      label: 'National accounts indicator (ESA 2010)',
      valuesCount: 25,
      sampleValues: [{ code: 'B1GQ', label: 'Gross domestic product at market prices' }],
    },
    {
      code: 'geo',
      label: 'Geopolitical entity (reporting)',
      valuesCount: 41,
      sampleValues: [
        { code: 'DE', label: 'Germany' },
        { code: 'FR', label: 'France' },
      ],
    },
    {
      code: 'time',
      label: 'Time',
      valuesCount: 51,
      sampleValues: [
        { code: '1975', label: '1975' },
        { code: '1976', label: '1976' },
      ],
    },
  ],
  timeRange: { start: '1975', end: '2024' },
  obsCount: 1_100_000,
  lastUpdated: '2026-05-01T00:00:00Z',
  metadataUrl: 'https://ec.europa.eu/eurostat/cache/metadata/en/nama_10_gdp_esms.htm',
};

describe('eurostatGetDatasetInfo', () => {
  beforeEach(() => {
    vi.mocked(getEurostatDataService).mockReturnValue({
      getDatasetInfo: vi.fn().mockResolvedValue(mockMeta),
    } as never);
  });

  it('returns dataset metadata for a valid code', async () => {
    const ctx = createMockContext({ errors: eurostatGetDatasetInfo.errors });
    const input = eurostatGetDatasetInfo.input.parse({ dataset_code: 'nama_10_gdp' });
    const result = await eurostatGetDatasetInfo.handler(input, ctx);
    expect(result.code).toBe('nama_10_gdp');
    expect(result.dimensions).toHaveLength(4);
    expect(result.obsCount).toBe(1_100_000);
    expect(result.timeRange.start).toBe('1975');
    // The time dimension reports the dataset's period count, not the metadata query's slice of 1.
    expect(result.dimensions.find((d) => d.code === 'time')?.valuesCount).toBe(51);
  });

  it('throws not_found for an unknown dataset code', async () => {
    vi.mocked(getEurostatDataService).mockReturnValue({
      getDatasetInfo: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('not found'), { data: { reason: 'not_found' } }),
        ),
    } as never);
    const ctx = createMockContext({ errors: eurostatGetDatasetInfo.errors });
    const input = eurostatGetDatasetInfo.input.parse({ dataset_code: 'nonexistent_xyz' });
    await expect(eurostatGetDatasetInfo.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found', recovery: { hint: expect.stringContaining('nonexistent_xyz') } },
    });
  });

  it('formats output with all required fields', () => {
    const blocks = eurostatGetDatasetInfo.format!(mockMeta);
    expect(blocks.some((b) => b.type === 'text')).toBe(true);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('nama_10_gdp');
    expect(text).toContain('GDP and main components');
    expect(text).toContain('1975');
    expect(text).toContain('2024');
    expect(text).toContain('1,100,000');
    expect(text).toContain('unit');
    expect(text).toContain('CP_MEUR');
    expect(text).toContain('esms.htm');
    expect(text).toContain('eurostat_get_methodology');
  });

  it('formats sparse metadata without metadataUrl', () => {
    const sparseMeta = {
      ...mockMeta,
      metadataUrl: undefined,
      dimensions: [
        {
          code: 'geo',
          label: 'Geopolitical entity',
          valuesCount: 2,
          sampleValues: [{ code: 'DE', label: 'Germany' }],
        },
      ],
    };
    const blocks = eurostatGetDatasetInfo.format!(sparseMeta);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('nama_10_gdp');
    expect(text).not.toContain('Metadata:');
    expect(text).not.toContain('eurostat_get_methodology');
  });

  it('advertises the annotation-derived fields as optional in the output schema', () => {
    // The wire contract, not just the handler: a payload with no annotation-derived values
    // must validate, or a sparse dataset cannot be represented without fabricating one.
    const parsed = eurostatGetDatasetInfo.output.parse({
      code: 'xyz',
      label: 'Sparse dataset',
      dimensions: [],
      timeRange: {},
    });
    expect(parsed.obsCount).toBeUndefined();
    expect(parsed.lastUpdated).toBeUndefined();
    expect(parsed.timeRange).toEqual({});
  });

  it('names absent annotation-derived metadata as unreported rather than zero or blank', () => {
    const sparseMeta = {
      code: 'xyz',
      label: 'Sparse dataset',
      dimensions: [
        {
          code: 'geo',
          label: 'Geopolitical entity',
          valuesCount: 1,
          sampleValues: [{ code: 'DE', label: 'Germany' }],
        },
      ],
      timeRange: {},
    };
    const blocks = eurostatGetDatasetInfo.format!(sparseMeta);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('**Observations:** not reported by Eurostat');
    expect(text).toContain('**Period:** not reported by Eurostat');
    expect(text).toContain('**Last updated:** not reported by Eurostat');
    // The pre-fix rendering of the same payload.
    expect(text).not.toContain('**Observations:** 0');
    expect(text).not.toContain('**Period:**  – ');
  });

  it('renders a half-known period range without inventing the missing bound', () => {
    const blocks = eurostatGetDatasetInfo.format!({
      ...mockMeta,
      timeRange: { start: '1975' },
    });
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('**Period:** 1975 – not reported by Eurostat');
  });

  it('returns sparse metadata unchanged through the handler', async () => {
    const sparseMeta = {
      code: 'xyz',
      label: 'Sparse dataset',
      dimensions: [],
      timeRange: {},
    };
    vi.mocked(getEurostatDataService).mockReturnValue({
      getDatasetInfo: vi.fn().mockResolvedValue(sparseMeta),
    } as never);
    const ctx = createMockContext({ errors: eurostatGetDatasetInfo.errors });
    const input = eurostatGetDatasetInfo.input.parse({ dataset_code: 'xyz' });
    const result = await eurostatGetDatasetInfo.handler(input, ctx);
    expect(result.obsCount).toBeUndefined();
    expect(result.lastUpdated).toBeUndefined();
    expect(result.timeRange.start).toBeUndefined();
    expect(result.timeRange.end).toBeUndefined();
  });

  it('advertises a dimension value set as optional in the output schema (#34)', () => {
    // The wire contract: a `time` entry whose count was never measured must validate, or the
    // only ways to answer are a fabricated number or a failed call.
    const parsed = eurostatGetDatasetInfo.output.parse({
      code: 'nama_10_gdp',
      label: 'GDP',
      dimensions: [{ code: 'time', label: 'Time' }],
      timeRange: {},
    });
    expect(parsed.dimensions[0]?.valuesCount).toBeUndefined();
    expect(parsed.dimensions[0]?.sampleValues).toBeUndefined();
  });

  it('surfaces an unmeasured time period count as omitted, not as one (#34)', async () => {
    vi.mocked(getEurostatDataService).mockReturnValue({
      getDatasetInfo: vi.fn().mockResolvedValue({
        ...mockMeta,
        dimensions: [
          ...mockMeta.dimensions.filter((d) => d.code !== 'time'),
          { code: 'time', label: 'Time' },
        ],
      }),
    } as never);
    const ctx = createMockContext({ errors: eurostatGetDatasetInfo.errors });
    const input = eurostatGetDatasetInfo.input.parse({ dataset_code: 'nama_10_gdp' });
    const result = await eurostatGetDatasetInfo.handler(input, ctx);
    const time = result.dimensions.find((d) => d.code === 'time');
    expect(time?.valuesCount).toBeUndefined();
    expect(time?.valuesCount).not.toBe(1);
    // The dimension is still advertised, and every measured dimension is untouched.
    expect(time?.label).toBe('Time');
    expect(result.dimensions.find((d) => d.code === 'geo')?.valuesCount).toBe(41);
  });

  it('formats an unmeasured dimension without crashing or printing "undefined" (#34)', () => {
    const blocks = eurostatGetDatasetInfo.format!({
      ...mockMeta,
      dimensions: [{ code: 'time', label: 'Time' }],
    });
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('value count not reported by Eurostat');
    expect(text).toContain('eurostat_get_dimension_values');
    expect(text).not.toContain('undefined');
  });

  it('formats hint when dimension has more values than sample', () => {
    const blocks = eurostatGetDatasetInfo.format!(mockMeta);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    // unit has 12 values but only 2 samples shown — expect "more" hint
    expect(text).toContain('more');
    expect(text).toContain('eurostat_get_dimension_values');
  });
});

// ---------------------------------------------------------------------------
// The metadata path end to end: the real data service, only fetch stubbed, so the
// SDMX fetch, the parse and its failure classification are what run.
// ---------------------------------------------------------------------------

/** The recorded dataflow, cut off inside the GEO codelist — three levels below the root. */
const TRUNCATED_DATAFLOW_XML = SDMX_DATAFLOW_XML.slice(
  0,
  SDMX_DATAFLOW_XML.indexOf('<s:Code id="DE111">') + 20,
);

interface StructureBodies {
  constraint?: { body: string; status?: number };
  dataflow?: { body: string; status?: number };
}

/** Answer the two structure reads from `bodies`, defaulting to the recorded fixtures. */
function structureFetch(bodies: StructureBodies) {
  return vi.fn(async (input: unknown): Promise<Response> => {
    const url = new URL(String(input));
    const code = url.pathname.split('/').at(-2)?.toUpperCase() ?? 'EARN_SES_ANNUAL';
    if (url.pathname.includes('/sdmx/2.1/dataflow/')) {
      const { body, status = 200 } = bodies.dataflow ?? {
        body: SDMX_DATAFLOW_XML.replaceAll('EARN_SES_ANNUAL', code),
      };
      return new Response(body, { status });
    }
    if (url.pathname.includes('/sdmx/2.1/contentconstraint/')) {
      const { body, status = 200 } = bodies.constraint ?? { body: SDMX_CONSTRAINT_XML };
      return new Response(body, { status });
    }
    return new Response(
      '{"warning":{"status":413,"label":"ASYNCHRONOUS_RESPONSE. Your request will be treated asynchronously."}}',
      { status: 200 },
    );
  });
}

const textOf = (result: { content: Array<{ type: string; text?: string }> }): string =>
  result.content.map((block) => block.text ?? '').join('\n');

const errorOf = (result: { structuredContent?: unknown }) =>
  (result.structuredContent as { error: { code: number; data: Record<string, unknown> } }).error;

describe('eurostatGetDatasetInfo — the metadata path through the real data service', () => {
  let fetchMock: ReturnType<typeof structureFetch>;

  const serve = (bodies: StructureBodies = {}) => {
    fetchMock = structureFetch(bodies);
    vi.stubGlobal('fetch', fetchMock);
  };

  beforeEach(() => {
    vi.mocked(getEurostatDataService).mockReturnValue(
      new EurostatDataService({} as never, {} as never),
    );
    serve();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads only the SDMX structure and constraint, never the Statistics API', async () => {
    const result = await runToolContract(eurostatGetDatasetInfo, {
      dataset_code: 'earn_ses_annual',
    });
    expect(result.isError).not.toBe(true);
    const paths = fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname);
    expect(paths).toHaveLength(2);
    expect(paths.every((path) => path.includes('/sdmx/2.1/'))).toBe(true);
    expect(paths.some((path) => path.includes('/statistics/1.0/'))).toBe(false);
    expect(result.structuredContent).not.toHaveProperty('doi');
    expect(textOf(result)).not.toContain('**DOI:**');
  });

  it.each([true, false])(
    'returns the published DOI on both surfaces with ESMS=%s',
    async (esms) => {
      const annotated = SDMX_DATAFLOW_XML.replace('EARN_SES_ANNUAL', 'NAMA_10_GDP').replace(
        '<c:Annotations>',
        `<c:Annotations>${GDP_DOI_ANNOTATION}`,
      );
      const body = esms
        ? annotated
        : annotated.replace(
            /<c:Annotation><c:AnnotationType>ESMS_HTML<\/c:AnnotationType>.*?<\/c:Annotation>/,
            '',
          );
      serve({ dataflow: { body } });
      const result = await runToolContract(eurostatGetDatasetInfo, { dataset_code: 'nama_10_gdp' });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toHaveProperty('doi', '10.2908/NAMA_10_GDP');
      expect(textOf(result)).toContain(
        '**DOI:** [10.2908/NAMA_10_GDP](<https://doi.org/10.2908/NAMA_10_GDP>)',
      );
      expect(textOf(result).includes('**Metadata:**')).toBe(esms);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it('surfaces a 404 structure read as not_found on both surfaces', async () => {
    serve({ dataflow: { body: 'Not found', status: 404 } });
    const result = await runToolContract(eurostatGetDatasetInfo, { dataset_code: 'nope_xyz' });
    expect(result.isError).toBe(true);
    expect(errorOf(result)).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: {
        reason: 'not_found',
        recovery: {
          hint: 'Dataset "nope_xyz" not found. Use eurostat_search_datasets or eurostat_browse_themes to find a valid code.',
        },
      },
    });
    expect(textOf(result)).toContain('reason not_found');
  });

  it.each([
    ['a dataflow cut off inside a nested codelist', { dataflow: { body: TRUNCATED_DATAFLOW_XML } }],
    ['an empty dataflow body', { dataflow: { body: '' } }],
    [
      'an HTML page answered with HTTP 200',
      { dataflow: { body: '<!DOCTYPE html><html><body>Service busy</body></html>' } },
    ],
    [
      'a dataflow that omits the requested dataset',
      { dataflow: { body: SDMX_DATAFLOW_XML.replaceAll('EARN_SES_ANNUAL', 'OTHER_SET') } },
    ],
    [
      'a content constraint cut off mid-region',
      {
        constraint: {
          body: SDMX_CONSTRAINT_XML.slice(0, SDMX_CONSTRAINT_XML.indexOf('<c:KeyValue id="geo">')),
        },
      },
    ],
  ] satisfies Array<[string, StructureBodies]>)(
    'surfaces %s as the declared upstream_fault on both surfaces',
    async (_label, bodies) => {
      serve(bodies);
      const result = await runToolContract(eurostatGetDatasetInfo, {
        dataset_code: 'earn_ses_annual',
      });
      expect(result.isError).toBe(true);
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({
        reason: 'upstream_fault',
        recovery: { hint: expect.stringContaining('earn_ses_annual') },
      });
      expect(error.data.recovery).toMatchObject({
        hint: expect.stringContaining('eurostat_query_dataset'),
      });
      const text = textOf(result);
      expect(text).toContain('malformed SDMX metadata');
      expect(text).toContain('Recovery:');
      expect(text).toContain('reason upstream_fault');
      expect(text).not.toMatch(/async/i);
    },
  );

  it('does not cache a failed structure read: the next call downloads it afresh', async () => {
    serve({ dataflow: { body: TRUNCATED_DATAFLOW_XML } });
    const failed = await runToolContract(eurostatGetDatasetInfo, {
      dataset_code: 'earn_ses_annual',
    });
    expect(errorOf(failed).data.reason).toBe('upstream_fault');

    serve();
    const recovered = await runToolContract(eurostatGetDatasetInfo, {
      dataset_code: 'earn_ses_annual',
    });
    expect(recovered.isError).not.toBe(true);
    expect(recovered.structuredContent).toMatchObject({
      code: 'earn_ses_annual',
      obsCount: 6160543,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  describe('an unavailable structure endpoint', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Run the call past the 1 s / 2 s / 4 s backoff (plus jitter) without waiting it out. */
    const callSettled = async (dataset_code: string) => {
      const pending = runToolContract(eurostatGetDatasetInfo, { dataset_code });
      await vi.advanceTimersByTimeAsync(60_000);
      return pending;
    };

    it('fails a Comext host answering 503 to everything as a retryable upstream_fault on both surfaces', async () => {
      fetchMock = vi.fn(
        async () => new Response('Service Unavailable', { status: 503, statusText: 'Unavailable' }),
      );
      vi.stubGlobal('fetch', fetchMock);

      const result = await callSettled('DS-045409');
      expect(result.isError).toBe(true);
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({
        reason: 'upstream_fault',
        retryable: true,
        recovery: { hint: expect.stringContaining('DS-045409') },
      });
      const hint = (error.data.recovery as { hint: string }).hint;
      expect(hint).toBe(
        'Eurostat\'s SDMX structure endpoint answered HTTP 503 for "DS-045409" on every attempt — an upstream outage, not a fault in the request. A failed read is not cached, so retry in a few minutes.',
      );
      const text = textOf(result);
      expect(text).toContain(`Recovery: ${hint}`);
      expect(text).toContain('reason upstream_fault · retryable');
      // Both structure reads ran their full retry loop before the failure was classified.
      expect(fetchMock).toHaveBeenCalledTimes(8);
    });

    it('fails an unreachable host the same way', async () => {
      fetchMock = vi.fn(async () => {
        throw new TypeError('fetch failed');
      });
      vi.stubGlobal('fetch', fetchMock);

      const result = await callSettled('nama_10_gdp');
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({ reason: 'upstream_fault', retryable: true });
      const hint = (error.data.recovery as { hint: string }).hint;
      expect(hint).toContain('could not be reached');
      expect(textOf(result)).toContain('reason upstream_fault · retryable');
    });

    it('keeps the unreadable-structure hint, not the outage one, for a malformed body', async () => {
      serve({ dataflow: { body: TRUNCATED_DATAFLOW_XML } });
      const result = await callSettled('earn_ses_annual');
      const error = errorOf(result);
      expect(error.data).toMatchObject({ reason: 'upstream_fault' });
      expect((error.data.recovery as { hint: string }).hint).toBe(
        'Eurostat returned a structure for "earn_ses_annual" that this server cannot read. A failed read is not cached, so retry in a few minutes. If it fails the same way, eurostat_query_dataset reads the dataset\'s observations, with their dimension codes and labels, from the Statistics API, which does not depend on this structure; start with last_n_periods: 1 to keep the match small.',
      );
      expect(error.data.retryable).toBeUndefined();
    });

    it.each([
      [403, false, 'Use eurostat_query_dataset'],
      [429, true, 'Retry in a few minutes, or use eurostat_query_dataset'],
    ] as const)(
      'reports HTTP %i with its retry policy and recovery',
      async (status, retryable, start) => {
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => new Response(null, { status })),
        );
        const result = await callSettled('nama_10_gdp');
        expect(errorOf(result).data).toMatchObject({
          reason: 'upstream_fault',
          status,
          retryable,
        });
        const hint = (errorOf(result).data.recovery as { hint: string }).hint;
        expect(hint.startsWith(start)).toBe(true);
        expect(textOf(result)).toContain(`HTTP ${status}`);
        expect(textOf(result)).toContain(`Recovery: ${hint}`);
      },
    );

    it('names an HTTP 501 the structure endpoint answered, rather than an unreadable structure (#94)', async () => {
      fetchMock = vi.fn(
        async () => new Response('Not Implemented', { status: 501, statusText: 'Not Implemented' }),
      );
      vi.stubGlobal('fetch', fetchMock);

      const result = await callSettled('nama_10_gdp');
      expect(result.isError).toBe(true);
      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({ reason: 'upstream_fault' });
      // A 501 is a deterministic refusal: no retry, and the error is not marked retryable.
      expect(error.data.retryable).toBeUndefined();
      const hint = (error.data.recovery as { hint: string }).hint;
      expect(hint).toBe(
        'Eurostat\'s SDMX structure endpoint answered HTTP 501 for "nama_10_gdp", a status this server does not retry on its own. A failed read is not cached, so retry in a few minutes. If it fails the same way, eurostat_query_dataset reads the dataset\'s observations, with their dimension codes and labels, from the Statistics API, which does not depend on this structure; start with last_n_periods: 1 to keep the match small.',
      );
      expect(hint).not.toContain('cannot read');
      const text = textOf(result);
      expect(text).toContain('answered HTTP 501 to the');
      expect(text).toContain(`Recovery: ${hint}`);
      expect(text).toContain('reason upstream_fault');
      expect(text).not.toContain('retryable');
      // One attempt per structure read: the fetch layer does not retry a 501.
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it('describes when an upstream structure failure permits retrying', () => {
    const when = eurostatGetDatasetInfo.errors?.find(
      ({ reason }) => reason === 'upstream_fault',
    )?.when;
    expect(when).toBe(
      'The structure request failed or Eurostat returned a structure this server cannot read. Temporary HTTP or network failures permit retrying.',
    );
  });

  it('declares exactly the failures its metadata path can raise', () => {
    expect(eurostatGetDatasetInfo.errors?.map(({ reason }) => reason)).toEqual([
      'not_found',
      'upstream_fault',
    ]);
  });

  it('keeps output without description or notes free of both fields and markdown sections (characterization)', async () => {
    const result = await runToolContract(eurostatGetDatasetInfo, {
      dataset_code: 'earn_ses_annual',
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).not.toHaveProperty('description');
    expect(result.structuredContent).not.toHaveProperty('notes');
    const text = textOf(result);
    expect(text).toContain(
      '# Structure of earnings survey: annual earnings\n**Code:** earn_ses_annual',
    );
    expect(text).not.toContain('**Notes:**');
  });

  it('returns the footnote workbook as a titled link on both surfaces', async () => {
    const body = dataflowWith({ code: 'une_rt_m', annotationsXml: UNE_FOOTNOTE_XML });
    serve({ dataflow: { body } });
    const result = await runToolContract(eurostatGetDatasetInfo, { dataset_code: 'une_rt_m' });
    const url =
      'https://ec.europa.eu/eurostat/cache/metadata/Annexes/une_rt_m_esms_an_footnote.xlsx';
    expect(result.structuredContent).toMatchObject({
      notes: [{ label: 'Footnote (metadata)', url }],
    });
    expect(textOf(result)).toContain(`[Footnote (metadata)](<${url}>)`);
  });

  it('surfaces description under the heading and notes as markdown links on both surfaces (#121)', async () => {
    const body = dataflowWith({
      code: 'prc_hicp_manr',
      descriptionsXml: HICP_MANR_DESCRIPTION_XML,
      annotationsXml: `${GDP_DOI_ANNOTATION.replaceAll('NAMA_10_GDP', 'PRC_HICP_MANR')}${HICP_MANR_NOTES_XML}`,
    });
    serve({ dataflow: { body } });
    const result = await runToolContract(eurostatGetDatasetInfo, {
      dataset_code: 'prc_hicp_manr',
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      code: 'prc_hicp_manr',
      description: expect.stringContaining(
        'no longer updated and replaced by dataset prc_hicp_minr (https://ec.europa.eu/eurostat/databrowser/bookmark/60ebcdf2-9eb8-4901-b98e-46b62b318ea4?lang=en&createdAt=2026-05-20T13:19:44Z)',
      ),
      notes: [
        {
          label: 'Information note',
          url: 'https://ec.europa.eu/eurostat/databrowser-backend/api/public/explanatory-notes/get/Info_note_HICP_COICOP18_20260128.pdf',
        },
      ],
    });
    const text = textOf(result);
    const headingIdx = text.indexOf('# Structure of earnings survey: annual earnings');
    const descIdx = text.indexOf('no longer updated and replaced by dataset prc_hicp_minr');
    const codeIdx = text.indexOf('**Code:** prc_hicp_manr');
    const doiIdx = text.indexOf('**DOI:**');
    const notesIdx = text.indexOf('**Notes:**');
    const dimsIdx = text.indexOf('## Dimensions');
    expect(headingIdx).toBeGreaterThanOrEqual(0);
    expect(descIdx).toBeGreaterThan(headingIdx);
    expect(codeIdx).toBeGreaterThan(descIdx);
    expect(notesIdx).toBeGreaterThan(doiIdx);
    expect(dimsIdx).toBeGreaterThan(notesIdx);
    expect(text).toContain(
      '- [Information note](<https://ec.europa.eu/eurostat/databrowser-backend/api/public/explanatory-notes/get/Info_note_HICP_COICOP18_20260128.pdf>)',
    );
  });

  it('keeps structuredContent raw while escaping note labels and preserving list descriptions in format() (#121)', () => {
    const richMeta = {
      ...mockMeta,
      metadataUrl: undefined,
      description: 'Overview [v2] *check*:\n- first item\n- second item',
      notes: [
        { label: 'Note [2026]', url: 'https://example.test/a(1)?x=1&y=2' },
        { label: 'Second note', url: 'https://example.test/b.pdf' },
      ],
    };
    const parsed = eurostatGetDatasetInfo.output.parse(richMeta);
    expect(parsed.description).toBe(richMeta.description);
    expect(parsed.notes).toEqual(richMeta.notes);

    const blocks = eurostatGetDatasetInfo.format!(parsed);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain(
      '# GDP and main components (output, expenditure and income)\n\nOverview [v2] *check*:\n- first item\n- second item\n\n**Code:** nama_10_gdp',
    );
    expect(text).toContain(
      '**Notes:**\n- [Note \\[2026\\]](<https://example.test/a(1)?x=1&y=2>)\n- [Second note](<https://example.test/b.pdf>)',
    );
  });

  it('includes level on non-geo sampleValues and renders [<v>] in content[], omitting it on geo and flat dimensions (#122)', async () => {
    serve({
      dataflow: { body: LEVELED_DATAFLOW_XML },
      constraint: { body: LEVELED_CONSTRAINT_XML },
    });
    const result = await runToolContract(eurostatGetDatasetInfo, {
      dataset_code: 'prc_hicp_minr',
    });
    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as {
      dimensions: Array<{
        code: string;
        sampleValues?: Array<{ code: string; label: string; level?: string }>;
      }>;
    };
    const coicop = structured.dimensions.find(({ code }) => code === 'coicop18');
    expect(coicop?.sampleValues?.slice(0, 3)).toEqual([
      { code: 'TOTAL', label: 'All-items HICP', level: 'AGG' },
      { code: 'NRG', label: 'Energy', level: 'AGG' },
      { code: 'CP01', label: 'Food and non-alcoholic beverages', level: '1' },
    ]);
    const citizen = structured.dimensions.find(({ code }) => code === 'citizen');
    expect(citizen?.sampleValues?.find(({ code }) => code === 'STLS')).toEqual({
      code: 'STLS',
      label: 'Stateless',
      level: 'OTH',
    });
    expect(citizen?.sampleValues?.find(({ code }) => code === 'UNANN')).not.toHaveProperty('level');
    const geo = structured.dimensions.find(({ code }) => code === 'geo');
    expect(geo?.sampleValues?.every((v) => !('level' in v))).toBe(true);
    const unit = structured.dimensions.find(({ code }) => code === 'unit');
    expect(unit?.sampleValues?.every((v) => !('level' in v))).toBe(true);

    const text = textOf(result);
    expect(text).toContain(
      '`TOTAL` All-items HICP [AGG], `NRG` Energy [AGG], `CP01` Food and non-alcoholic beverages [1]',
    );
    expect(text).toContain('`DE` Germany [0], `FR` France [0], `STLS` Stateless [OTH]');
    expect(text).toContain('`UNANN` Unannotated citizen code');
    expect(text).not.toContain('`UNANN` Unannotated citizen code [');
    expect(text).toContain(
      '### Geopolitical entity (reporting) (`geo`) — 7 values\nSample: `EU27_2020` European Union - 27 countries, `EA20` Euro area - 20 countries, `DE` Germany, `FR` France, `DE1` Baden-Württemberg, `DE11` Stuttgart, `DE111` Stuttgart, Stadtkreis',
    );
  });
});
