/**
 * @fileoverview Unit tests for EurostatBulkService — positional key building,
 * SOAP fault and async-queue classification, gzip sniffing off the stream, the
 * streaming byte budget, and wide-TSV to long-row expansion.
 *
 * The TSV fixtures are literal bytes copied from live Eurostat responses,
 * including their CRLF line endings and the trailing space Eurostat pads every
 * period column and cell value with. Nothing here re-derives the cell grammar —
 * a helper that split cells the way the parser does would only prove the helper
 * and the parser agree.
 *
 * @module tests/services/eurostat-bulk-service.test
 */

import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  // A request no test arranged fails loudly instead of resolving to undefined.
  fetchWithTimeout: vi.fn(async (url: unknown) => {
    throw new Error(`Unmocked fetchWithTimeout: ${String(url)}`);
  }),
}));

import { fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import * as serverConfig from '@/config/server-config.js';
import {
  buildKeyPath,
  bulkRowSchema,
  classifyXmlBody,
  EurostatBulkService,
  getEurostatBulkService,
  initEurostatBulkService,
  parseCell,
  parseHeader,
} from '@/services/eurostat-bulk/eurostat-bulk-service.js';
import type { BulkRow, BulkStats, TsvHeader } from '@/services/eurostat-bulk/types.js';
import { comextFixture } from '../helpers/comext-fixtures.js';

const mockConfig = {} as never;
const mockStorage = {} as never;

/**
 * A three-period slice of `nama_10_gdp`, byte-for-byte as Eurostat serves it:
 * comma-joined dimension key, `\TIME_PERIOD` on the header's first field, a
 * trailing space on every period name and every cell value, CRLF line endings,
 * and a final CRLF.
 */
const NAMA_TSV =
  'freq,unit,na_item,geo\\TIME_PERIOD\t2022 \t2023 \t2024 \r\n' +
  'A,CP_MEUR,B1G,AT\t402767.1 \t429634.3 \t443546.0 \r\n' +
  'A,CP_MEUR,B1G,DE\t3591874.0 p\t3853937.0 p\t3921311.0 p\r\n';

/** A `sts_inpr_m` slice carrying both a missing cell and a confidential one. */
const CONF_TSV =
  'freq,indic_bt,nace_r2,s_adj,unit,geo\\TIME_PERIOD\t2023-01 \t2023-02 \r\n' +
  'M,PRD,B,CA,I21,BG\t94.4 p\t: \r\n' +
  'M,PRD,B,CA,I21,IE\t: @C\t: @C\r\n';

const FAULT_100 =
  '<?xml version="1.0" encoding="UTF-8"?><S:Fault xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><faultcode>100</faultcode><faultstring>ERR_NOT_FOUND_2: DATA_SET:NO_SUCH is not available for dissemination.</faultstring></S:Fault>';
const FAULT_140 =
  '<?xml version="1.0" encoding="UTF-8"?><S:Fault xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><faultcode>140</faultcode><faultstring>INVALID_QUERY_NB_FILTERS: Incorrect number of filters</faultstring></S:Fault>';
/** Fault 140 again, but for a period literal the endpoint cannot parse (`startPeriod=banana`). */
const FAULT_140_PERIOD =
  '<?xml version="1.0" encoding="UTF-8"?><S:Fault xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><faultcode>140</faultcode><faultstring>TIME_PERIOD_FILTER_SPEC_INVALID: Impossible to apply time dimension filtering</faultstring></S:Fault>';
const FAULT_150 =
  '<?xml version="1.0" encoding="UTF-8"?><S:Fault xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><faultcode>150</faultcode><faultstring>INVALID_QUERY_DIMENSION_VALUE: Query is invalid as per its structure&apos;s definition. The following values for dimension are not allowed: UNIT=NOTAUNIT.</faultstring></S:Fault>';
const FAULT_UNKNOWN =
  '<?xml version="1.0" encoding="UTF-8"?><S:Fault xmlns:S="http://schemas.xmlsoap.org/soap/envelope/"><faultcode>999</faultcode><faultstring>SOMETHING_ELSE: unmodelled</faultstring></S:Fault>';
/** Arrives on HTTP 200 in place of data — parsed as TSV it would look like a header of XML. */
const QUEUE_ENVELOPE =
  '<?xml version="1.0" encoding="UTF-8" ?>\n<env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/"><env:Header/><env:Body><ns0:syncResponse xmlns:ns0="http://estat.ec.europa.eu/disschain/soap/extraction"><processingTime>92</processingTime><queued><id>e3d39a1b-27eb-4ce4-936d-8f95b23bf74f</id><status>SUBMITTED</status></queued></ns0:syncResponse></env:Body></env:Envelope>';
/**
 * The ticket Eurostat answered a monthly `DS-045409` download with on HTTP 200, verbatim; the
 * identical download was served on a repeat 2½ minutes later (#106).
 */
const QUEUE_TICKET = readFileSync(
  new URL('../fixtures/ds-045409-queue-ticket.xml', import.meta.url),
  'utf8',
);

/** Wrap explicit byte chunks in a Response, so chunk boundaries are part of the fixture. */
function responseOf(chunks: Uint8Array[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Response(body, { status: 200 }) as Response;
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Split a byte array at an explicit offset, to exercise cross-chunk buffering. */
function splitAt(bytes: Uint8Array, offset: number): Uint8Array[] {
  return [bytes.subarray(0, offset), bytes.subarray(offset)];
}

function mockBody(chunks: Uint8Array[]): void {
  vi.mocked(fetchWithTimeout).mockResolvedValue(responseOf(chunks));
}

/** Consume the full row source so assertions include streaming failures and final counters. */
async function collectRows(source: AsyncIterable<BulkRow>): Promise<BulkRow[]> {
  const rows: BulkRow[] = [];
  for await (const row of source) rows.push(row);
  return rows;
}

async function drain(
  svc: EurostatBulkService,
  dataset = 'nama_10_gdp',
  order: string[] = [],
  filters: Record<string, string[]> = {},
): Promise<{ header: TsvHeader; rows: BulkRow[]; stats: BulkStats }> {
  const ctx = createMockContext();
  const dl = await svc.startDownload(dataset, order, filters, undefined, undefined, ctx);
  const rows: BulkRow[] = [];
  for await (const row of dl.rows()) rows.push(row);
  return { header: dl.header, rows, stats: dl.stats };
}

describe('parseHeader', () => {
  it('reads the dimension names off the key field and strips the TIME_PERIOD suffix', () => {
    const header = parseHeader('freq,unit,na_item,geo\\TIME_PERIOD\t2022 \t2023 ');
    expect(header.dimensions).toEqual(['freq', 'unit', 'na_item', 'geo']);
  });

  it('trims the trailing space Eurostat pads every period column with', () => {
    const header = parseHeader('freq,geo\\TIME_PERIOD\t2023-01 \t2023-02 ');
    expect(header.periods).toEqual(['2023-01', '2023-02']);
  });

  it('reads a seven-dimension header', () => {
    const header = parseHeader(
      'freq,unit,c_resid,citizen,sex,age,geo\\TIME_PERIOD\t2021 \t2022 \t2023 ',
    );
    expect(header.dimensions).toEqual(['freq', 'unit', 'c_resid', 'citizen', 'sex', 'age', 'geo']);
    expect(header.periods).toHaveLength(3);
  });

  it('rejects a header with no period columns', () => {
    expect(() => parseHeader('freq,geo\\TIME_PERIOD')).toThrow(McpError);
  });

  it('rejects a header with no dimension names', () => {
    expect(() => parseHeader('\t2023 ')).toThrow(McpError);
  });
});

describe('parseCell', () => {
  it('reads a plain value', () => {
    expect(parseCell('402767.1 ')).toEqual({ value: 402767.1, flag: null, conf: null });
  });

  it('reads a value carrying an observation flag', () => {
    expect(parseCell('3591874.0 p')).toEqual({ value: 3591874, flag: 'p', conf: null });
  });

  it('reads a composite observation flag as one code', () => {
    expect(parseCell('12.5 bdep')).toEqual({ value: 12.5, flag: 'bdep', conf: null });
  });

  it('reads the missing marker as a null value, not an absent cell', () => {
    expect(parseCell(': ')).toEqual({ value: null, flag: null, conf: null });
  });

  it('reads a confidential cell: no value, no obs flag, conf status after the @', () => {
    expect(parseCell(': @C')).toEqual({ value: null, flag: null, conf: 'C' });
  });

  it('reads an observation flag and a conf status together', () => {
    expect(parseCell('7.0 p@C')).toEqual({ value: 7, flag: 'p', conf: 'C' });
  });

  it('reports a wholly empty cell as no observation at all', () => {
    expect(parseCell('')).toBeUndefined();
    expect(parseCell('   ')).toBeUndefined();
  });

  it('reads a value with no trailing space at end of line', () => {
    expect(parseCell('100')).toEqual({ value: 100, flag: null, conf: null });
  });

  it('keeps a non-numeric value as text with a null value, never NaN (#46)', () => {
    expect(parseCell('n/a ')).toEqual({ value: null, flag: null, conf: null, text: 'n/a' });
  });

  it('reads a PRODCOM ":C" with no space as a confidential null, not text (#46)', () => {
    expect(parseCell(':C')).toEqual({ value: null, flag: null, conf: 'C' });
  });

  it('keeps a PRODCOM unit such as "KG" verbatim as text (#46)', () => {
    expect(parseCell('KG')).toEqual({ value: null, flag: null, conf: null, text: 'KG' });
  });

  it('prefers a conf status behind the @ over one decoded from the value', () => {
    expect(parseCell(':N @C')).toEqual({ value: null, flag: null, conf: 'C' });
  });

  it('reads an empty value carrying a flag as missing, not as zero', () => {
    // Number('') is 0, so an empty value reaching the numeric branch would fabricate
    // an observation of zero where Eurostat reported none.
    expect(parseCell(' p')).toEqual({ value: null, flag: 'p', conf: null });
    expect(parseCell(' @C')).toEqual({ value: null, flag: null, conf: 'C' });
  });
});

describe('buildKeyPath', () => {
  const order = ['freq', 'unit', 'na_item', 'geo'];

  it('emits one position per dimension, including the unfiltered ones', () => {
    expect(buildKeyPath(order, { na_item: ['B1G'], geo: ['AT'] })).toBe('..B1G.AT');
  });

  it('joins multiple accepted values with +', () => {
    expect(buildKeyPath(order, { geo: ['AT', 'DE', 'FR'] })).toBe('...AT+DE+FR');
  });

  it('keeps the key arity equal to the dimension count whatever is filtered', () => {
    for (const filters of [
      { freq: ['A'] },
      { geo: ['AT'] },
      { freq: ['A'], unit: ['CP_MEUR'], na_item: ['B1G'], geo: ['AT'] },
    ]) {
      expect(buildKeyPath(order, filters)?.split('.')).toHaveLength(order.length);
    }
  });

  it('places an upper-case filter key the same as its lower-case form (#54)', () => {
    expect(buildKeyPath(order, { GEO: ['AT'], Na_Item: ['B1G'] })).toBe('..B1G.AT');
  });

  it('merges the values of two keys that differ only in case', () => {
    expect(buildKeyPath(order, { geo: ['AT'], GEO: ['DE'] })).toBe('...AT+DE');
  });

  it('omits the key segment entirely when nothing is filtered', () => {
    expect(buildKeyPath(order, {})).toBeUndefined();
    expect(buildKeyPath(order, { geo: [] })).toBeUndefined();
  });

  it('drops blank and whitespace-only values instead of emitting an empty position (#61)', () => {
    expect(buildKeyPath(order, { geo: ['', 'DE'] })).toBe('...DE');
    expect(buildKeyPath(order, { geo: ['  ', 'AT', '\t'], unit: [''] })).toBe('...AT');
    expect(buildKeyPath(order, { geo: [''] })).toBeUndefined();
    expect(buildKeyPath(order, { geo: ['  '] })).toBeUndefined();
    // A key whose values are all blank is unset, the same as an empty array: no rejection.
    expect(buildKeyPath(order, { country: [''] })).toBeUndefined();
  });

  it('reads "+" inside a value as OR and drops its blank pieces (#100)', () => {
    expect(buildKeyPath(order, { geo: ['DE+FR'] })).toBe('...DE+FR');
    expect(buildKeyPath(order, { geo: ['DE+'] })).toBe('...DE');
    expect(buildKeyPath(order, { geo: ['+'] })).toBeUndefined();
  });

  it('rejects a filter naming a dimension the dataset does not have, listing the real ones', () => {
    try {
      buildKeyPath(order, { country: ['AT'] });
      expect.unreachable('expected a validation error');
    } catch (err) {
      expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
      expect((err as McpError).data).toMatchObject({ reason: 'invalid_dimension' });
      expect((err as Error).message).toContain('freq, unit, na_item, geo');
    }
  });

  it('rejects "time" as a filter — it is not part of the positional key', () => {
    expect(() => buildKeyPath(order, { time: ['2024'] })).toThrow(McpError);
  });

  describe('where the period goes, said only for a time key (#109)', () => {
    const thrown = (filters: Record<string, string[]>): McpError => {
      try {
        buildKeyPath(order, filters);
      } catch (err) {
        return err as McpError;
      }
      throw new Error('expected a validation error');
    };
    const TIME_SENTENCE = 'The time dimension is filtered with since_period/until_period instead.';

    for (const key of ['time', 'time_period', 'TIME', 'Time_Period', 'TIME_PERIOD']) {
      it(`closes the message with the period inputs for "${key}"`, () => {
        const err = thrown({ [key]: ['2024'], geo: ['DE'] });
        expect(err.message).toBe(
          `Filter names "${key}", which is not a dimension of this dataset. Filterable dimensions, in key order: freq, unit, na_item, geo. ${TIME_SENTENCE}`,
        );
        expect(err.data).toEqual({
          reason: 'invalid_dimension',
          unknownDimensions: [key],
          dimensionOrder: order,
        });
      });
    }

    it('leaves the period inputs out when no unknown key is a time key', () => {
      const err = thrown({ country: ['DE'], nation: ['FR'] });
      expect(err.message).toBe(
        'Filter names "country", "nation", which are not dimensions of this dataset. Filterable dimensions, in key order: freq, unit, na_item, geo.',
      );
      expect(err.data).toEqual({
        reason: 'invalid_dimension',
        unknownDimensions: ['country', 'nation'],
        dimensionOrder: order,
      });
    });

    it('says it once beside another unknown key', () => {
      const err = thrown({ time: ['2019', '2024'], country: ['DE'] });
      expect(err.message).toBe(
        `Filter names "time", "country", which are not dimensions of this dataset. Filterable dimensions, in key order: freq, unit, na_item, geo. ${TIME_SENTENCE}`,
      );
      expect((err.data as { unknownDimensions: string[] }).unknownDimensions).toEqual([
        'time',
        'country',
      ]);
    });

    it('does not read a key that merely contains "time" as a time key', () => {
      expect(thrown({ worktime: ['FT'] }).message).not.toContain(TIME_SENTENCE);
    });
  });
});

describe('classifyXmlBody', () => {
  it('maps faultcode 100 to not_found', () => {
    try {
      classifyXmlBody(FAULT_100, 'no_such');
      expect.unreachable('expected a throw');
    } catch (err) {
      expect((err as McpError).code).toBe(JsonRpcErrorCode.NotFound);
      expect((err as McpError).data).toMatchObject({ reason: 'not_found', faultcode: '100' });
    }
  });

  it('maps faultcode 140 INVALID_QUERY_NB_FILTERS to filter_arity', () => {
    try {
      classifyXmlBody(FAULT_140, 'nama_10_gdp');
      expect.unreachable('expected a throw');
    } catch (err) {
      expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
      expect((err as McpError).data).toMatchObject({ reason: 'filter_arity', faultcode: '140' });
      expect((err as Error).message).toContain('INVALID_QUERY_NB_FILTERS');
    }
  });

  it('maps faultcode 140 TIME_PERIOD_FILTER_SPEC_INVALID to invalid_period, not filter_arity', () => {
    try {
      classifyXmlBody(FAULT_140_PERIOD, 'nama_10_gdp');
      expect.unreachable('expected a throw');
    } catch (err) {
      expect((err as McpError).code).toBe(JsonRpcErrorCode.ValidationError);
      expect((err as McpError).data).toMatchObject({ reason: 'invalid_period', faultcode: '140' });
      expect((err as Error).message).toContain('TIME_PERIOD_FILTER_SPEC_INVALID');
      expect((err as Error).message).not.toMatch(/number of filter positions/);
    }
  });

  it('maps faultcode 150 to invalid_dimension and decodes the entity-escaped detail', () => {
    try {
      classifyXmlBody(FAULT_150, 'nama_10_gdp');
      expect.unreachable('expected a throw');
    } catch (err) {
      expect((err as McpError).data).toMatchObject({
        reason: 'invalid_dimension',
        faultcode: '150',
      });
      expect((err as Error).message).toContain("structure's definition");
      expect((err as Error).message).not.toContain('&apos;');
    }
  });

  it('decodes an escaped ampersand once, not into the entity behind it', () => {
    // Entities decode in one pass: decoding &amp; before the rest turns &amp;lt; into a tag.
    try {
      classifyXmlBody(FAULT_150.replace('&apos;', '&amp;lt;'), 'x');
      expect.unreachable('expected a throw');
    } catch (err) {
      expect((err as Error).message).toContain('&lt;');
      expect((err as Error).message).not.toContain('<');
    }
  });

  it('decodes each predefined entity in the fault string', () => {
    try {
      classifyXmlBody(
        FAULT_150.replace('&apos;', ' &lt;a&gt; &quot;b&quot; &apos;c&apos; d&amp;e '),
        'x',
      );
      expect.unreachable('expected a throw');
    } catch (err) {
      expect((err as Error).message).toContain(` <a> "b" 'c' d&e s definition`);
    }
  });

  it('maps an unmodelled faultcode to upstream_fault rather than guessing', () => {
    try {
      classifyXmlBody(FAULT_UNKNOWN, 'x');
      expect.unreachable('expected a throw');
    } catch (err) {
      expect((err as McpError).data).toMatchObject({ reason: 'upstream_fault', faultcode: '999' });
    }
  });

  it('maps the SUBMITTED queue envelope to async_queued, retryable by the caller (#106)', () => {
    try {
      classifyXmlBody(QUEUE_ENVELOPE, 'migr_asyrescra');
      expect.unreachable('expected a throw');
    } catch (err) {
      expect((err as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect((err as McpError).data).toEqual({
        reason: 'async_queued',
        datasetCode: 'migr_asyrescra',
        retryable: true,
      });
      expect((err as Error).message).toBe(
        'Eurostat is preparing the extraction of "migr_asyrescra" in the background and has not served it yet: the SDMX endpoint answered with a "SUBMITTED" queue ticket instead of data.',
      );
    }
  });

  describe('fault 150, split on its TIME_PERIOD clause (#84)', () => {
    /** Fault strings as both hosts send them, entity escapes included. */
    const fault150 = (tail: string) => FAULT_150.replace('UNIT=NOTAUNIT.', tail);
    const thrown = (xml: string, dataset = 'nama_10_gdp'): McpError => {
      try {
        classifyXmlBody(xml, dataset);
      } catch (err) {
        return err as McpError;
      }
      throw new Error('expected a throw');
    };

    for (const tail of [
      'TIME_PERIOD: &gt;=2022-06-01 and &lt;=2023-06-30.',
      'TIME_PERIOD: &gt;=2025-06-01.',
      'TIME_PERIOD: &lt;=1975-06-30.',
      'TIME_PERIOD: &gt;=2031-01-01 and &lt;=2032-12-31.',
    ]) {
      it(`reads "${tail}" as a period range`, () => {
        const err = thrown(fault150(tail));
        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.data).toMatchObject({
          reason: 'invalid_dimension',
          periodRange: true,
          faultcode: '150',
        });
        expect(err.message).toBe(
          'Eurostat rejected the period range for "nama_10_gdp": it selects no period of the dataset (fault 150).',
        );
      });
    }

    it('keeps the requested days out of the message, since a one-day download sends the next day', () => {
      expect(
        thrown(fault150('TIME_PERIOD: &gt;=2022-06-15 and &lt;=2022-06-16.')).message,
      ).not.toContain('2022-06-16');
    });

    for (const tail of [
      'GEO=QQ.',
      'GEO=QQ, UNIT=FAKE.',
      'REPORTER=QQ.',
      'GEO=TIME_PERIOD:.',
      'GEO=TIME_PERIOD: &gt;=2020.',
      'GEO=x: TIME_PERIOD: &gt;=2020.',
      'GEO=QQ, UNIT=TIME_PERIOD: &lt;=2020.',
    ]) {
      it(`keeps "${tail}" a filter fault`, () => {
        const err = thrown(fault150(tail));
        expect(err.data).toMatchObject({ reason: 'invalid_dimension', faultcode: '150' });
        expect(err.data).not.toHaveProperty('periodRange');
        expect(err.message).toMatch(/^Eurostat rejected a filter value\. /);
      });
    }

    it('keeps the wording of a filter fault whole', () => {
      expect(thrown(fault150('GEO=QQ.')).message).toBe(
        "Eurostat rejected a filter value. This fault also covers a period range outside the dataset's coverage. Eurostat fault 150: INVALID_QUERY_DIMENSION_VALUE: Query is invalid as per its structure's definition. The following values for dimension are not allowed: GEO=QQ.",
      );
    });
  });
});

describe('bulkRowSchema', () => {
  it('declares exactly the columns an expanded row carries, in the same order', async () => {
    const svc = new EurostatBulkService(mockConfig, mockStorage);
    mockBody([utf8(NAMA_TSV)]);
    const { header, rows } = await drain(svc);
    const schema = bulkRowSchema(header.dimensions);
    expect(schema.map((c) => c.name)).toEqual(Object.keys(rows[0] as BulkRow));
  });

  it('types the measure DOUBLE so an integer-only prefix is not inferred as BIGINT', () => {
    const schema = bulkRowSchema(['geo']);
    expect(schema.find((c) => c.name === 'obs_value')?.type).toBe('DOUBLE');
    expect(schema.every((c) => c.nullable)).toBe(true);
  });
});

describe('EurostatBulkService — streaming', () => {
  let svc: EurostatBulkService;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new EurostatBulkService(mockConfig, mockStorage);
  });

  it('expands a wide CRLF body into one row per populated cell', async () => {
    mockBody([utf8(NAMA_TSV)]);
    const { rows, stats } = await drain(svc);

    expect(rows).toHaveLength(6);
    expect(rows[0]).toEqual({
      freq: 'A',
      unit: 'CP_MEUR',
      na_item: 'B1G',
      geo: 'AT',
      time: '2022',
      obs_value: 402767.1,
      obs_flag: null,
      obs_flag_label: null,
      conf_status: null,
      conf_status_label: null,
    });
    expect(rows[3]).toMatchObject({ geo: 'DE', time: '2022', obs_value: 3591874, obs_flag: 'p' });
    expect(stats.rowCount).toBe(6);
  });

  it('emits the last line of a body that ends without a newline', async () => {
    mockBody([utf8(NAMA_TSV.trimEnd())]);
    const { rows } = await drain(svc);
    expect(rows).toHaveLength(6);
  });

  it('reassembles a line split across chunk boundaries', async () => {
    const bytes = utf8(NAMA_TSV);
    // Mid-way through the first data row, so the row spans both chunks.
    mockBody(splitAt(bytes, 60));
    const { rows } = await drain(svc);
    expect(rows).toHaveLength(6);
    expect(rows[1]).toMatchObject({ geo: 'AT', time: '2023', obs_value: 429634.3 });
  });

  it('reassembles a body delivered one byte at a time', async () => {
    const bytes = utf8(NAMA_TSV);
    mockBody([...bytes].map((b) => Uint8Array.of(b)));
    const { rows } = await drain(svc);
    expect(rows).toHaveLength(6);
  });

  it('resolves flag labels from the static dictionary and leaves unknown codes unlabelled', async () => {
    mockBody([utf8('freq,geo\\TIME_PERIOD\t2023 \t2024 \r\nA,AT\t1.0 p\t2.0 zz\r\n')]);
    const { rows } = await drain(svc);
    expect(rows[0]).toMatchObject({ obs_flag: 'p', obs_flag_label: 'provisional' });
    expect(rows[1]).toMatchObject({ obs_flag: 'zz', obs_flag_label: null });
  });

  it('keeps a missing observation and decodes the confidentiality flag behind the @', async () => {
    mockBody([utf8(CONF_TSV)]);
    const { rows, stats } = await drain(svc);

    expect(rows).toHaveLength(4);
    expect(rows[1]).toMatchObject({ geo: 'BG', time: '2023-02', obs_value: null, obs_flag: null });
    expect(rows[2]).toMatchObject({
      geo: 'IE',
      obs_value: null,
      conf_status: 'C',
      conf_status_label: 'confidential',
    });
    expect(stats.missingCount).toBe(3);
  });

  it('drops cells the header names no period for rather than emitting a blank time', async () => {
    // A line with more cells than the header has period columns: the surplus has no
    // period to belong to, so it is not an observation.
    mockBody([utf8('freq,geo\\TIME_PERIOD\t2023 \r\nA,AT\t1.0 \t2.0 \t3.0 \r\n')]);
    const { rows } = await drain(svc);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ time: '2023', obs_value: 1 });
  });

  it('skips a cell that is empty on both sides of the value/flag split', async () => {
    mockBody([utf8('freq,geo\\TIME_PERIOD\t2023 \t2024 \r\nA,AT\t\t5.0 \r\n')]);
    const { rows } = await drain(svc);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ time: '2024', obs_value: 5 });
  });

  it('reports the periods that actually carried an observation', async () => {
    mockBody([utf8(NAMA_TSV)]);
    const { stats } = await drain(svc);
    expect(stats.periodsSeen).toEqual(['2022', '2023', '2024']);
  });

  it('returns no rows for a header-only body', async () => {
    mockBody([utf8('freq,geo\\TIME_PERIOD\t2023 \r\n')]);
    const { rows, stats } = await drain(svc);
    expect(rows).toEqual([]);
    expect(stats.rowCount).toBe(0);
  });

  it('reports periods ascending even when the body emits them out of order', async () => {
    // Period columns are not guaranteed ascending, and periodRange is read off the
    // ends of this list — so insertion order is not the same thing as sorted.
    mockBody([utf8('freq,geo\\TIME_PERIOD\t2024 \t2022 \t2023 \r\nA,AT\t3.0 \t1.0 \t2.0 \r\n')]);
    const { stats } = await drain(svc);
    expect(stats.periodsSeen).toEqual(['2022', '2023', '2024']);
  });

  it('reads a header line far longer than the XML peek window without losing columns', async () => {
    // A daily series carries one period field per business day — 13,852 fields and
    // 166 KB on ert_bil_eur_d. Buffering the header to a fixed window would parse a
    // prefix of it as the whole header, drop every period past the cap, and read the
    // header's own tail as a data line.
    const periods = Array.from({ length: 2_000 }, (_, i) => {
      const day = String((i % 28) + 1).padStart(2, '0');
      return `${1974 + Math.floor(i / 28)}-01-${day}`;
    });
    const body = `freq,geo\\TIME_PERIOD\t${periods.join(' \t')} \r\nA,AT\t${periods
      .map((_, i) => `${i}.0 `)
      .join('\t')}\r\n`;
    const bytes = utf8(body);
    expect(body.indexOf('\r\n')).toBeGreaterThan(20_000);

    // 4 KB chunks, so the header spans many reads.
    const chunks: Uint8Array[] = [];
    for (let at = 0; at < bytes.length; at += 4_096) chunks.push(bytes.subarray(at, at + 4_096));
    mockBody(chunks);

    const { header, rows, stats } = await drain(svc);
    expect(header.periods).toHaveLength(periods.length);
    expect(header.periods.at(-1)).toBe(periods.at(-1));
    expect(rows).toHaveLength(periods.length);
    expect(stats.rowCount).toBe(periods.length);
    // Every row is a real observation, not a fragment of the header line read as data.
    for (const row of rows) {
      expect(row.freq).toBe('A');
      expect(row.geo).toBe('AT');
      expect(row.obs_value).not.toBeNull();
    }
  });

  it('cancels the response body when the row generator is abandoned part-way', async () => {
    // A canvas append that throws mid-stream abandons the generator. Releasing the
    // reader's lock without cancelling would leave the transfer undrained.
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(utf8(NAMA_TSV));
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.mocked(fetchWithTimeout).mockResolvedValue(new Response(body, { status: 200 }));

    const dl = await svc.startDownload('x', [], {}, undefined, undefined, createMockContext());
    const iterator = dl.rows();
    await iterator.next();
    await iterator.return(undefined);

    expect(cancelled).toBe(true);
  });

  describe('gzip sniffing', () => {
    it('decompresses a body whose only signal is the magic bytes', async () => {
      // No Content-Encoding and no Content-Disposition: only the stream says gzip.
      mockBody([new Uint8Array(gzipSync(Buffer.from(NAMA_TSV)))]);
      const { rows, stats } = await drain(svc);
      expect(stats.compressed).toBe(true);
      expect(rows).toHaveLength(6);
      expect(rows[0]).toMatchObject({ geo: 'AT', obs_value: 402767.1 });
    });

    it('sniffs correctly when the magic bytes are split across chunks', async () => {
      const gz = new Uint8Array(gzipSync(Buffer.from(NAMA_TSV)));
      mockBody([gz.subarray(0, 1), gz.subarray(1)]);
      const { rows, stats } = await drain(svc);
      expect(stats.compressed).toBe(true);
      expect(rows).toHaveLength(6);
    });

    it('leaves a plain body alone', async () => {
      mockBody([utf8(NAMA_TSV)]);
      const { stats } = await drain(svc);
      expect(stats.compressed).toBe(false);
    });

    it('needs both magic bytes, not just the first', async () => {
      const bytes = utf8(NAMA_TSV);
      const spoofed = new Uint8Array(bytes.length + 2);
      spoofed.set([0x1f, 0x00]);
      spoofed.set(bytes, 2);
      mockBody([spoofed]);
      const { stats } = await drain(svc);
      expect(stats.compressed).toBe(false);
    });

    it('counts decoded bytes, not wire bytes, for a compressed body', async () => {
      const gz = new Uint8Array(gzipSync(Buffer.from(NAMA_TSV)));
      mockBody([gz]);
      const { stats } = await drain(svc);
      expect(stats.bytesRead).toBe(utf8(NAMA_TSV).length);
      expect(stats.bytesRead).toBeGreaterThan(gz.length);
    });
  });

  describe('byte budget', () => {
    const original = process.env.EUROSTAT_BULK_MAX_BYTES;

    afterEach(() => {
      if (original === undefined) delete process.env.EUROSTAT_BULK_MAX_BYTES;
      else process.env.EUROSTAT_BULK_MAX_BYTES = original;
      vi.resetModules();
    });

    /**
     * A header chunk followed by one data row per chunk, so the budget can be
     * set to stop the transfer with chunks still unsent.
     */
    const ROW_CHUNKS = ['AT', 'BE', 'CZ', 'DE', 'ES', 'FI', 'FR', 'HU'].map((geo, i) =>
      utf8(`A,${geo}\t${i + 1}.0 \r\n`),
    );
    const HEADER_CHUNK = utf8('freq,geo\\TIME_PERIOD\t2023 \r\n');

    it('keeps complete rows already delivered before a later chunk exceeds the budget (characterization)', async () => {
      const { svc: fresh } = await freshServiceWithBudget(
        HEADER_CHUNK.length + ROW_CHUNKS[0]!.length + 1,
        [HEADER_CHUNK, ...ROW_CHUNKS],
      );
      const dl = await fresh.startDownload('x', [], {}, undefined, undefined, createMockContext());
      expect((await collectRows(dl.rows())).map((row) => row.geo)).toEqual(['AT']);
      expect(dl.stats.budgetExceeded).toBe('bytes');
    });

    it.each([false, true])(
      'consumes complete rows within a single oversized decoded chunk (gzip=%s)',
      async (gzip) => {
        const plain = utf8(`geo\\TIME_PERIOD\t2024 \nDE\t42 \nFR\t43 \n${'IT\t44 \n'.repeat(10)}`);
        const { svc: fresh } = await freshServiceWithBudget(40, [gzip ? gzipSync(plain) : plain]);
        const dl = await fresh.startDownload(
          'x',
          [],
          {},
          undefined,
          undefined,
          createMockContext(),
        );
        expect((await collectRows(dl.rows())).map((row) => row.geo)).toEqual(['DE', 'FR']);
        expect(dl.stats).toMatchObject({
          budgetExceeded: 'bytes',
          bytesRead: 40,
          rowCount: 2,
          compressed: gzip,
        });
      },
    );

    it.each(
      [false, true].flatMap((gzip) =>
        [1, 7, 1_000].flatMap((chunkSize) =>
          [1, 20, 22, 25].map((budget) => ({ gzip, chunkSize, budget })),
        ),
      ),
    )(
      'reports local exhaustion at $budget bytes (gzip=$gzip, chunks=$chunkSize)',
      async ({ gzip, chunkSize, budget }) => {
        const plain = utf8('geo\\TIME_PERIOD\t2024 \nDE\t42 \nFR\t43 \n');
        const bytes = gzip ? gzipSync(plain) : plain;
        const chunks: Uint8Array[] = [];
        for (let offset = 0; offset < bytes.length; offset += chunkSize)
          chunks.push(bytes.subarray(offset, offset + chunkSize));
        const { svc: fresh } = await freshServiceWithBudget(budget, chunks);
        const run = async () => {
          const dl = await fresh.startDownload(
            'x',
            [],
            {},
            undefined,
            undefined,
            createMockContext(),
          );
          return collectRows(dl.rows());
        };
        const failure = await run().then(
          () => undefined,
          (err: unknown) => err as { data?: Record<string, unknown> },
        );
        expect(failure).toMatchObject({
          data: {
            reason: 'byte_budget_exceeded',
            maxBytes: budget,
            bytesRead: budget,
            rowCount: 0,
          },
        });
        // The download tool's contract entry supplies the recovery hint, not the service.
        expect(failure?.data).not.toHaveProperty('recovery');
      },
    );

    it.each(
      [false, true].flatMap((gzip) => [1, 7, 1_000].map((chunkSize) => ({ gzip, chunkSize }))),
    )(
      'keeps complete UTF-8 rows and drops a cut character (gzip=$gzip, chunks=$chunkSize)',
      async ({ gzip, chunkSize }) => {
        const prefix = 'geo\\TIME_PERIOD\t2024 \r\n日本\t42 \r\n';
        const plain = utf8(`${prefix}日本\t43 \r\nFR\t44 \r\n`);
        // Two bytes into the following three-byte UTF-8 character, with one valid row retained.
        const budget = utf8(prefix).length + 2;
        const bytes = gzip ? gzipSync(plain) : plain;
        const chunks: Uint8Array[] = [];
        for (let offset = 0; offset < bytes.length; offset += chunkSize)
          chunks.push(bytes.subarray(offset, offset + chunkSize));
        const { svc: fresh } = await freshServiceWithBudget(budget, chunks);
        const dl = await fresh.startDownload(
          'x',
          [],
          {},
          undefined,
          undefined,
          createMockContext(),
        );
        const rows = await collectRows(dl.rows());
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ geo: '日本', obs_value: 42, time: '2024' });
        expect(JSON.stringify(rows)).not.toContain('�');
        expect(dl.stats).toMatchObject({ bytesRead: budget, budgetExceeded: 'bytes', rowCount: 1 });
      },
    );

    it('stops the transfer with chunks unsent rather than draining and reporting after', async () => {
      // Budget covers the header plus three rows. The remaining five chunks must never
      // be requested — a budget checked after the fact would have pulled all eight.
      const budget = HEADER_CHUNK.length + ROW_CHUNKS.slice(0, 3).reduce((n, c) => n + c.length, 0);
      const { svc: fresh, delivered } = await freshServiceWithBudget(budget, [
        HEADER_CHUNK,
        ...ROW_CHUNKS,
      ]);
      const ctx = createMockContext();
      const dl = await fresh.startDownload('x', [], {}, undefined, undefined, ctx);
      const rows: BulkRow[] = [];
      for await (const row of dl.rows()) rows.push(row);

      expect(dl.stats.budgetExceeded).toBe('bytes');
      expect(rows.map((r) => r.geo)).toEqual(['AT', 'BE', 'CZ']);
      expect(delivered()).toBeLessThan(1 + ROW_CHUNKS.length);
    });

    it('drops the line the budget cut in half instead of emitting a truncated row', async () => {
      const whole = utf8(
        'freq,geo\\TIME_PERIOD\t2023 \r\nA,AT\t1.0 \r\nA,BE\t2.0 \r\nA,CZ\t3.0 \r\nA,DE\t4.0 \r\n',
      );
      // Eight-byte chunks, with the budget landing part-way through the "CZ" row, so the
      // last text the parser sees ends in a fragment of a line rather than at a newline.
      const chunks: Uint8Array[] = [];
      for (let at = 0; at < whole.length; at += 8) chunks.push(whole.subarray(at, at + 8));
      const { svc: fresh } = await freshServiceWithBudget(58, chunks);
      const ctx = createMockContext();
      const dl = await fresh.startDownload('x', [], {}, undefined, undefined, ctx);
      const rows: BulkRow[] = [];
      for await (const row of dl.rows()) rows.push(row);

      expect(dl.stats.budgetExceeded).toBe('bytes');
      // Every emitted row is whole: no null dimension, no null period.
      for (const row of rows) {
        expect(row.geo).toBeTruthy();
        expect(row.time).toBe('2023');
        expect(row.obs_value).not.toBeNull();
      }
      expect(rows.map((r) => r.geo)).toEqual(['AT', 'BE']);
    });

    it('leaves budgetExceeded false when the body fits', async () => {
      const bytes = utf8(NAMA_TSV);
      const { svc: fresh, delivered } = await freshServiceWithBudget(bytes.length * 10, [bytes]);
      const ctx = createMockContext();
      const dl = await fresh.startDownload('x', [], {}, undefined, undefined, ctx);
      for await (const _row of dl.rows()) {
        // drained for the counters
      }
      expect(dl.stats.budgetExceeded).toBe(false);
      expect(dl.stats.rowCount).toBe(6);
      expect(delivered()).toBe(1);
    });
  });

  describe('non-data responses', () => {
    it('detects the queue envelope arriving as HTTP 200 instead of parsing it as TSV', async () => {
      mockBody([utf8(QUEUE_ENVELOPE)]);
      await expect(drain(svc)).rejects.toMatchObject({ data: { reason: 'async_queued' } });
    });

    it('fails on the one request a captured queue ticket answered, as sent (#106)', async () => {
      mockBody([utf8(QUEUE_TICKET)]);
      const err = await svc
        .startDownload('DS-045409', [], {}, undefined, undefined, createMockContext())
        .then(
          () => expect.unreachable('expected a throw'),
          (error: unknown) => error as McpError,
        );
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      // Exactly the classification: no retry count or wrapping an exhausted retry adds.
      expect(err.message).toBe(
        'Eurostat is preparing the extraction of "DS-045409" in the background and has not served it yet: the SDMX endpoint answered with a "SUBMITTED" queue ticket instead of data.',
      );
      expect(err.data).toEqual({
        reason: 'async_queued',
        datasetCode: 'DS-045409',
        retryable: true,
      });
      expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    });

    it('still classifies the queue envelope when a chunk ends at the XML declaration', async () => {
      // The declaration ends in a newline; buffering only to that break would hand the
      // classifier the declaration alone and lose the syncResponse marker behind it.
      const bytes = utf8(QUEUE_ENVELOPE);
      mockBody(splitAt(bytes, QUEUE_ENVELOPE.indexOf('\n') + 1));
      await expect(drain(svc)).rejects.toMatchObject({ data: { reason: 'async_queued' } });
    });

    it('still classifies a fault split across chunks', async () => {
      const bytes = utf8(FAULT_150);
      mockBody(splitAt(bytes, 60));
      await expect(drain(svc)).rejects.toMatchObject({
        data: { reason: 'invalid_dimension', faultcode: '150' },
      });
    });

    it('classifies a SOAP fault carried on the thrown non-2xx error body', async () => {
      vi.mocked(fetchWithTimeout).mockRejectedValue(
        new McpError(JsonRpcErrorCode.NotFound, 'HTTP 404', {
          body: FAULT_100,
          status: 404,
          errorSource: 'FetchHttpError',
        }),
      );
      await expect(drain(svc, 'no_such')).rejects.toMatchObject({
        data: { reason: 'not_found', faultcode: '100' },
      });
    });

    it('classifies a period fault 140 carried on the thrown 400 body as invalid_period', async () => {
      vi.mocked(fetchWithTimeout).mockRejectedValue(
        new McpError(JsonRpcErrorCode.InvalidRequest, 'HTTP 400', {
          body: FAULT_140_PERIOD,
          status: 400,
          errorSource: 'FetchHttpError',
        }),
      );
      await expect(drain(svc)).rejects.toMatchObject({
        data: { reason: 'invalid_period', faultcode: '140' },
      });
    });

    it('rethrows a non-2xx error whose body is not a fault envelope', async () => {
      const raw = new McpError(JsonRpcErrorCode.ServiceUnavailable, 'gateway down', {
        body: 'upstream timeout',
      });
      vi.mocked(fetchWithTimeout).mockRejectedValue(raw);
      await expect(drain(svc)).rejects.toBe(raw);
    });

    it('rejects an empty body rather than reporting an empty download', async () => {
      mockBody([]);
      await expect(drain(svc)).rejects.toMatchObject({ data: { reason: 'upstream_fault' } });
    });
  });

  it('builds the SDMX URL with the positional key and the period range', async () => {
    mockBody([utf8(NAMA_TSV)]);
    const ctx = createMockContext();
    const dl = await svc.startDownload(
      'nama_10_gdp',
      ['freq', 'unit', 'na_item', 'geo'],
      { na_item: ['B1G'], geo: ['AT', 'DE'] },
      '2022',
      '2024',
      ctx,
    );
    expect(dl.url).toContain('/sdmx/2.1/data/nama_10_gdp/');
    expect(decodeURIComponent(dl.url)).toContain('/nama_10_gdp/..B1G.AT+DE?');
    expect(dl.url).toContain('format=TSV');
    expect(dl.url).toContain('startPeriod=2022');
    expect(dl.url).toContain('endPeriod=2024');
  });

  it('omits the key segment when nothing is filtered', async () => {
    mockBody([utf8(NAMA_TSV)]);
    const ctx = createMockContext();
    const dl = await svc.startDownload('nama_10_gdp', [], {}, undefined, undefined, ctx);
    expect(dl.url).toContain('/sdmx/2.1/data/nama_10_gdp?');
  });
});

/**
 * Eurostat ignores a range whose first and last day are the same day and answers with
 * the whole series, so one day goes out as that day and the next. The bodies are live
 * `ert_bil_eur_d` replies: 2022-06-15 and -16 are a Wednesday and a Thursday, 2022-06-19
 * is a Sunday whose reply holds only Monday, and 2022-06-17 a Friday whose reply holds
 * only itself.
 */
describe('EurostatBulkService — a one-day range (#88)', () => {
  const HEAD = 'freq,statinfo,unit,currency\\TIME_PERIOD';
  const WEDNESDAY_THURSDAY = `${HEAD}\t2022-06-15 \t2022-06-16 \r\nD,AVG,NAC,USD\t1.0431 \t1.0400 \r\n`;
  const MONDAY_ONLY = `${HEAD}\t2022-06-20 \r\nD,AVG,NAC,USD\t1.0517 \r\n`;
  const FRIDAY_ONLY = `${HEAD}\t2022-06-17 \r\nD,AVG,NAC,USD\t1.0486 \r\n`;

  let svc: EurostatBulkService;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new EurostatBulkService(mockConfig, mockStorage);
  });

  const download = async (body: string, sinceP?: string, untilP?: string) => {
    mockBody([utf8(body)]);
    const dl = await svc.startDownload(
      'ert_bil_eur_d',
      [],
      {},
      sinceP,
      untilP,
      createMockContext(),
    );
    const rows = await collectRows(dl.rows());
    return { rows, stats: dl.stats, url: new URL(dl.url) };
  };

  for (const [since, until, start, end] of [
    ['2022-06-15', '2022-06-15', '2022-06-15', '2022-06-16'],
    ['2022-D166', '2022-D166', '2022-06-15', '2022-06-16'],
    ['2022-06-15', '2022-D166', '2022-06-15', '2022-06-16'],
    ['2022-06-30', '2022-06', '2022-06-30', '2022-07-01'],
    ['2022', '2022-01-01', '2022-01-01', '2022-01-02'],
    ['2022-12-31', '2022', '2022-12-31', '2023-01-01'],
  ] as const) {
    it(`requests ${since} to ${until} as ${start} and ${end}`, async () => {
      const { url } = await download(WEDNESDAY_THURSDAY, since, until);
      expect(url.searchParams.get('startPeriod')).toBe(start);
      expect(url.searchParams.get('endPeriod')).toBe(end);
    });
  }

  for (const [label, since, until] of [
    ['two days', '2022-06-15', '2022-06-16'],
    ['one month', '2022-06', '2022-06'],
    ['one year', '2022', '2022'],
    ['one week', '2022-W24', '2022-W24'],
  ] as const) {
    it(`sends ${label} unchanged and keeps every column`, async () => {
      const { rows, url } = await download(WEDNESDAY_THURSDAY, since, until);
      expect(url.searchParams.get('startPeriod')).toBe(since);
      expect(url.searchParams.get('endPeriod')).toBe(until);
      expect(rows.map((row) => row.time)).toEqual(['2022-06-15', '2022-06-16']);
    });
  }

  it('drops the next day from the rows and from every counter', async () => {
    const { rows, stats } = await download(WEDNESDAY_THURSDAY, '2022-06-15', '2022-06-15');
    expect(rows).toEqual([
      expect.objectContaining({ time: '2022-06-15', currency: 'USD', obs_value: 1.0431 }),
    ]);
    expect(stats.rowCount).toBe(1);
    expect(stats.periodsSeen).toEqual(['2022-06-15']);
  });

  it('does not count a missing cell in the dropped column', async () => {
    const { stats } = await download(
      WEDNESDAY_THURSDAY.replace('1.0400 ', ': '),
      '2022-06-15',
      '2022-06-15',
    );
    expect(stats.rowCount).toBe(1);
    expect(stats.missingCount).toBe(0);
  });

  it('counts a missing cell in the kept column', async () => {
    const { rows, stats } = await download(
      WEDNESDAY_THURSDAY.replace('1.0431 ', ': '),
      '2022-06-15',
      '2022-06-15',
    );
    expect(rows).toEqual([expect.objectContaining({ time: '2022-06-15', obs_value: null })]);
    expect(stats.missingCount).toBe(1);
  });

  it('keeps an unflagged ":" in the kept column as its row, with no period carrying an observation (#93)', async () => {
    const { rows, stats } = await download(
      WEDNESDAY_THURSDAY.replace('1.0431 ', ': '),
      '2022-06-15',
      '2022-06-15',
    );
    expect(rows).toEqual([
      expect.objectContaining({ time: '2022-06-15', obs_value: null, obs_flag: null }),
    ]);
    expect(stats).toMatchObject({ rowCount: 1, missingCount: 1 });
    expect(stats.periodsSeen).toEqual([]);
  });

  it('counts an unflagged ":" only against the kept column (#90)', async () => {
    // The kept day is unflagged and the dropped day carries a value; then the reverse. A
    // second series publishes both days, so each day lies inside the daily span.
    const GBP = 'D,AVG,NAC,GBP\t0.8585 \t0.8590 \r\n';
    const keptMissing = await download(
      `${WEDNESDAY_THURSDAY.replace('1.0431 ', ': ')}${GBP}`,
      '2022-06-15',
      '2022-06-15',
    );
    expect(keptMissing.stats.absentCellCount).toBe(0);
    const droppedMissing = await download(
      `${WEDNESDAY_THURSDAY.replace('1.0400 ', ': ')}${GBP}`,
      '2022-06-15',
      '2022-06-15',
    );
    expect(droppedMissing.stats.absentCellCount).toBe(0);
    // Both days kept: the Thursday is a day the USD series lacks.
    const bothKept = await download(
      `${WEDNESDAY_THURSDAY.replace('1.0400 ', ': ')}${GBP}`,
      '2022-06-15',
      '2022-06-16',
    );
    expect(bothKept.stats.absentCellCount).toBe(1);
  });

  it('names no dropped day among the periods outside a span', async () => {
    // Thursday is dropped before anything is counted, though no series observes it.
    const { stats } = await download(
      WEDNESDAY_THURSDAY.replace('1.0400 ', ': '),
      '2022-06-15',
      '2022-06-15',
    );
    expect(stats).toMatchObject({ rowCount: 1, absentCellCount: 0 });
    expect(stats.outsideSpans).toBeUndefined();
  });

  it('decides which filter values have an observation from the kept day alone (#96)', async () => {
    // USD publishes only the dropped Thursday; GBP publishes the kept Wednesday.
    mockBody([
      utf8(`${WEDNESDAY_THURSDAY.replace('1.0431 ', ': ')}D,AVG,NAC,GBP\t0.8585 \t: \r\n`),
    ]);
    const dl = await svc.startDownload(
      'ert_bil_eur_d',
      ['freq', 'statinfo', 'unit', 'currency'],
      { currency: ['USD', 'GBP'] },
      '2022-06-15',
      '2022-06-15',
      createMockContext(),
    );
    const rows = await collectRows(dl.rows());
    expect(rows.map((row) => [row.currency, row.obs_value])).toEqual([
      ['USD', null],
      ['GBP', 0.8585],
    ]);
    expect(dl.stats.emptyValues).toEqual({ currency: ['USD'] });
  });

  it('keeps that day across every series of the table', async () => {
    const { rows } = await download(
      `${WEDNESDAY_THURSDAY}D,AVG,NAC,GBP\t0.8585 \t0.8590 \r\n`,
      '2022-06-15',
      '2022-06-15',
    );
    expect(rows.map((row) => [row.currency, row.time])).toEqual([
      ['USD', '2022-06-15'],
      ['GBP', '2022-06-15'],
    ]);
  });

  it('holds the day alone when the next one is unpublished', async () => {
    const { rows, stats } = await download(FRIDAY_ONLY, '2022-06-17', '2022-06-17');
    expect(rows).toEqual([expect.objectContaining({ time: '2022-06-17', obs_value: 1.0486 })]);
    expect(stats.periodsSeen).toEqual(['2022-06-17']);
  });

  it('yields no row when the reply holds only the next day', async () => {
    const { rows, stats } = await download(MONDAY_ONLY, '2022-06-19', '2022-06-19');
    expect(rows).toEqual([]);
    expect(stats.rowCount).toBe(0);
    expect(stats.missingCount).toBe(0);
    expect(stats.periodsSeen).toEqual([]);
  });
});

/**
 * An unflagged `:` (no flag, no status, no text) is a period the series lacks: the
 * Statistics API has no cell there. The recorded body is `nama_10_gdp` DE+FR, CP_MEUR,
 * B1GQ, 1975–1995, where Germany starts in 1991 and its 16 earlier cells are bare `:`.
 */
describe('EurostatBulkService — unflagged ":" cells (#90, #93)', () => {
  const NAMA_DE_FR = readFileSync(
    new URL('../fixtures/nama-10-gdp-de-fr-1975-to-1995.tsv', import.meta.url),
    'utf8',
  );
  const [NAMA_HEADER = '', DE_LINE = '', FR_LINE = ''] = NAMA_DE_FR.split('\n');
  const NAMA_DE = `${NAMA_HEADER}\n${DE_LINE}\n`;
  /** `DS-045409`, annual beside monthly with `freq` unfiltered: each series pads the other's periods. */
  const MIXED = comextFixture('ds-045409-de-fr-2023-06-to-2024.tsv');
  const YEARS = Array.from({ length: 21 }, (_, i) => String(1975 + i));

  let svc: EurostatBulkService;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new EurostatBulkService(mockConfig, mockStorage);
  });

  const downloadOf = async (body: string | Uint8Array[], dataset = 'nama_10_gdp') => {
    mockBody(typeof body === 'string' ? [utf8(body)] : body);
    return drain(svc, dataset);
  };

  describe('what the rows already are (characterization)', () => {
    it('stages each unflagged ":" as a null row with no flag and no status', async () => {
      const { rows, stats } = await downloadOf(NAMA_DE_FR);
      expect(stats).toMatchObject({ rowCount: 42, missingCount: 16, budgetExceeded: false });
      expect(rows.filter((row) => row.geo === 'DE').map((row) => row.time)).toEqual(YEARS);
      expect(rows.filter((row) => row.obs_value === null)).toEqual(
        YEARS.slice(0, 16).map((time) => ({
          freq: 'A',
          unit: 'CP_MEUR',
          na_item: 'B1GQ',
          geo: 'DE',
          time,
          obs_value: null,
          obs_flag: null,
          obs_flag_label: null,
          conf_status: null,
          conf_status_label: null,
        })),
      );
      expect(rows.find((row) => row.geo === 'DE' && row.time === '1991')).toMatchObject({
        obs_value: 1517932.9,
      });
      expect(rows.find((row) => row.geo === 'FR' && row.time === '1975')).toMatchObject({
        obs_value: 288049.5,
      });
    });

    it('stages the cross-frequency padding of a mixed-frequency slice as null rows', async () => {
      const { rows, stats } = await downloadOf(MIXED, 'DS-045409');
      expect(stats).toMatchObject({ rowCount: 40, missingCount: 20 });
      expect(
        rows.filter((row) => row.obs_value === null).map((row) => `${row.freq}:${row.time}`),
      ).toEqual([
        ...['06', '07', '08', '09', '10', '11', '12'].map((m) => `A:2023-${m}`),
        ...Array.from({ length: 12 }, (_, i) => `A:2024-${String(i + 1).padStart(2, '0')}`),
        'M:2024',
      ]);
    });
  });

  describe('absentCellCount (#90)', () => {
    it('counts the unflagged ":" cells of a series in periods of its own frequency', async () => {
      const { stats } = await downloadOf(NAMA_DE_FR);
      expect(stats.absentCellCount).toBe(16);
      expect(stats).toMatchObject({ rowCount: 42, missingCount: 16 });
    });

    it('counts none of the cross-frequency padding of a mixed-frequency slice', async () => {
      const { stats } = await downloadOf(MIXED, 'DS-045409');
      expect(stats.absentCellCount).toBe(0);
      expect(stats.rowCount).toBe(40);
    });

    it('counts a gap in a period of the series’ own frequency on a mixed-frequency slice', async () => {
      // 2023-07 of the monthly series made unflagged: a month the monthly series lacks.
      const { stats } = await downloadOf(MIXED.replace('\t6156409286\t', '\t:\t'), 'DS-045409');
      expect(stats.absentCellCount).toBe(1);
      expect(stats).toMatchObject({ rowCount: 40, missingCount: 21 });
    });

    it('never counts a flagged ":" — ": u", ": @C" and ": m" are observations', async () => {
      // The flagged cells hold both edges of the span, so the bare 2021 falls inside it.
      const { stats } = await downloadOf(
        'freq,geo\\TIME_PERIOD\t2019 \t2020 \t2021 \t2022 \t2023 \r\nA,AT\t: u\t: @C\t: \t1.0 \t: m\r\n',
      );
      expect(stats.absentCellCount).toBe(1);
      expect(stats).toMatchObject({ rowCount: 5, missingCount: 4 });
    });

    it('counts a line that carries only flagged ":" cells beside its unflagged ones', async () => {
      const { stats } = await downloadOf(
        'freq,geo\\TIME_PERIOD\t2022 \t2023 \t2024 \r\nA,IE\t: @C\t: \t: @C\r\n',
      );
      expect(stats.absentCellCount).toBe(1);
    });

    it('never counts a text value — ":C" and "KG" are observations', async () => {
      const { stats } = await downloadOf(
        'freq,reporter,product,indicators\\TIME_PERIOD\t2021 \t2022 \t2023 \r\n' +
          'A,DE,P1,QNTUNIT\tKG\t: \t:C\r\n' +
          'A,DE,P1,PVALFLAG\t:C\t:C\t: \r\n',
        'DS-059358',
      );
      expect(stats.absentCellCount).toBe(2);
      expect(stats.missingCount).toBe(6);
    });

    it('counts nothing on the recorded PRODCOM body, whose null cells are all text', async () => {
      const { stats } = await downloadOf(comextFixture('ds-059358-de-2022.tsv'), 'DS-059358');
      expect(stats.missingCount).toBeGreaterThan(0);
      expect(stats.absentCellCount).toBe(0);
    });

    it('counts nothing for a line whose every cell is an unflagged ":"', async () => {
      const { stats } = await downloadOf(
        'freq,geo\\TIME_PERIOD\t2022 \t2023 \t2024 \r\nA,AT\t: \t: \t: \r\nA,BE\t1.0 \t: \t2.0 \r\n',
      );
      expect(stats.absentCellCount).toBe(1);
      expect(stats).toMatchObject({ rowCount: 6, missingCount: 4 });
    });

    it('counts across a line split between chunks, delivered a byte at a time', async () => {
      const { stats } = await downloadOf([...utf8(NAMA_DE_FR)].map((b) => Uint8Array.of(b)));
      expect(stats.absentCellCount).toBe(16);
      expect(stats.rowCount).toBe(42);
    });

    it('counts the last line of a body that ends without a newline', async () => {
      const { stats } = await downloadOf(`${NAMA_HEADER}\n${FR_LINE}\n${DE_LINE}`);
      expect(stats.absentCellCount).toBe(16);
    });

    it('counts no unflagged ":" in a column whose period code has no known shape', async () => {
      // 2024-H1 carries a value and 2024-H2 is bare: neither shape is known, so the line
      // carries no frequency 2024-H2 could be a lacked period of. 2025 is a lacked year,
      // inside the span 2026 closes.
      const { stats } = await downloadOf(
        'freq,geo\\TIME_PERIOD\t2024 \t2024-H1 \t2024-H2 \t2025 \t2026 \r\nA,DE\t1.0 \t2.0 \t: \t: \t3.0 \r\n',
      );
      expect(stats.absentCellCount).toBe(1);
      expect(stats).toMatchObject({ rowCount: 5, missingCount: 2 });
      expect(stats.periodsSeen).toEqual(['2024', '2024-H1', '2026']);
      expect(stats.outsideSpans).toBeUndefined();
    });
  });

  /**
   * Per frequency, the span runs from the earliest to the latest period any downloaded
   * line has an observation in. Periods outside it are padding or a slice that starts
   * later or lags the dataset; their rows stay staged, out of absentCellCount (#97).
   */
  describe('the span of periods with an observation (#97)', () => {
    const range = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => String(from + i));
    const months = (year: number, from: number, to: number) =>
      Array.from(
        { length: to - from + 1 },
        (_, i) => `${year}-${String(from + i).padStart(2, '0')}`,
      );

    it('leaves out the years before a slice that starts later, and counts their rows apart', async () => {
      const { rows, stats } = await downloadOf(NAMA_DE);
      expect(stats).toMatchObject({ rowCount: 21, missingCount: 16, absentCellCount: 0 });
      expect(rows).toHaveLength(21);
      expect(stats.outsideSpans).toEqual({
        rowCount: 16,
        spans: [
          {
            frequency: 'A',
            kind: 'edges',
            first: '1991',
            last: '1995',
            before: range(1975, 1990),
            after: [],
          },
        ],
      });
    });

    it('leaves out the months a host pads the range with (issue #97 step 2)', async () => {
      const { rows, stats } = await downloadOf(
        comextFixture('ds-045409-m-de-fr-it-es-us-2204-since-2026-01.tsv'),
        'DS-045409',
      );
      expect(stats).toMatchObject({ rowCount: 48, missingCount: 16, absentCellCount: 0 });
      expect(rows.filter((row) => row.obs_value === null)).toHaveLength(16);
      expect(stats.outsideSpans).toEqual({
        rowCount: 16,
        spans: [
          {
            frequency: 'M',
            kind: 'edges',
            first: '2026-01',
            last: '2026-08',
            before: [],
            after: months(2026, 9, 12),
          },
        ],
      });
    });

    it('settles each frequency of a mixed slice on its own, whatever the column order', async () => {
      // The header puts annual 2025 before 2025-01 and 2026 before 2026-01.
      const { stats } = await downloadOf(
        comextFixture('ds-045409-de-fr-us-2204-since-2025-01.tsv'),
        'DS-045409',
      );
      expect(stats).toMatchObject({ rowCount: 104, absentCellCount: 0 });
      expect(stats.outsideSpans).toEqual({
        rowCount: 20,
        spans: [
          {
            frequency: 'M',
            kind: 'edges',
            first: '2025-01',
            last: '2026-08',
            before: [],
            after: months(2026, 9, 12),
          },
          {
            frequency: 'A',
            kind: 'edges',
            first: '2025',
            last: '2025',
            before: [],
            after: ['2026'],
          },
        ],
      });
    });

    it('leaves out the years a slice lags the dataset by', async () => {
      const { stats } = await downloadOf(
        readFileSync(
          new URL('../fixtures/nama-10r-2gdp-no02-since-2020.tsv', import.meta.url),
          'utf8',
        ),
        'nama_10r_2gdp',
      );
      expect(stats).toMatchObject({ rowCount: 5, missingCount: 3, absentCellCount: 0 });
      expect(stats.outsideSpans).toEqual({
        rowCount: 3,
        spans: [
          {
            frequency: 'A',
            kind: 'edges',
            first: '2020',
            last: '2021',
            before: [],
            after: ['2022', '2023', '2024'],
          },
        ],
      });
    });

    it('keeps counting the years one series lacks where another publishes them', async () => {
      // DE11 publishes 2020–2024, so NO02's bare 2022–2024 lie inside the span.
      const { stats } = await downloadOf(
        readFileSync(
          new URL('../fixtures/nama-10r-2gdp-de11-no02-ch01-since-2020.tsv', import.meta.url),
          'utf8',
        ),
        'nama_10r_2gdp',
      );
      expect(stats).toMatchObject({ rowCount: 10, missingCount: 3, absentCellCount: 3 });
      expect(stats.outsideSpans).toBeUndefined();
    });

    it('keeps counting a period inside the span that no series has an observation in', async () => {
      const { stats } = await downloadOf(
        'freq,geo\\TIME_PERIOD\t2020 \t2021 \t2022 \r\nA,AT\t1.0 \t: \t2.0 \r\nA,BE\t3.0 \t: \t4.0 \r\n',
      );
      expect(stats.absentCellCount).toBe(2);
      expect(stats.outsideSpans).toBeUndefined();
    });

    it('names both ends of a frequency with a gap left inside', async () => {
      const { stats } = await downloadOf(
        'freq,geo\\TIME_PERIOD\t2019 \t2020 \t2021 \t2022 \t2023 \r\nA,AT\t: \t1.0 \t: \t2.0 \t: \r\n',
      );
      expect(stats.absentCellCount).toBe(1);
      expect(stats.outsideSpans).toEqual({
        rowCount: 2,
        spans: [
          {
            frequency: 'A',
            kind: 'edges',
            first: '2020',
            last: '2022',
            before: ['2019'],
            after: ['2023'],
          },
        ],
      });
    });

    it('names a frequency no line has an observation of, and counts its rows', async () => {
      // A monthly series beside an annual column it pads: no line observes 2024.
      const { stats } = await downloadOf(
        'freq,geo\\TIME_PERIOD\t2024 \t2024-01 \t2024-02 \r\nM,AT\t: \t1.0 \t2.0 \r\n',
      );
      expect(stats).toMatchObject({ rowCount: 3, absentCellCount: 0 });
      expect(stats.outsideSpans).toEqual({
        rowCount: 1,
        spans: [{ frequency: 'A', kind: 'empty', periods: ['2024'] }],
      });
    });

    it('agrees with the recorded mixed-frequency pair, which pads nothing outside a span', async () => {
      const { stats } = await downloadOf(MIXED, 'DS-045409');
      expect(stats.absentCellCount).toBe(0);
      expect(stats.outsideSpans).toBeUndefined();
    });
  });

  describe('periodsSeen holds only periods carrying an observation (#93)', () => {
    it('leaves the unflagged ":" periods out of the range', async () => {
      const { stats } = await downloadOf(NAMA_DE);
      expect(stats.periodsSeen).toEqual(['1991', '1992', '1993', '1994', '1995']);
      expect(stats).toMatchObject({ rowCount: 21, missingCount: 16, absentCellCount: 0 });
    });

    it('keeps every period another series carries', async () => {
      const { stats } = await downloadOf(NAMA_DE_FR);
      expect(stats.periodsSeen).toEqual(YEARS);
    });

    it('lets a flagged ":" at either edge set the bound', async () => {
      const { stats } = await downloadOf(
        'freq,geo\\TIME_PERIOD\t2019 \t2020 \t2021 \t2022 \t2023 \r\nA,AT\t: u\t: @C\t1.0 \t: m\t: \r\n',
      );
      expect(stats.periodsSeen).toEqual(['2019', '2020', '2021', '2022']);
    });

    it('lets a text value set the bound', async () => {
      const { stats } = await downloadOf(
        'freq,reporter,product,indicators\\TIME_PERIOD\t2021 \t2022 \t2023 \r\nA,DE,P1,QNTUNIT\tKG\t:C\t: \r\n',
        'DS-059358',
      );
      expect(stats.periodsSeen).toEqual(['2021', '2022']);
    });

    it('stays empty when every row is an unflagged ":"', async () => {
      const { rows, stats } = await downloadOf('freq,geo\\TIME_PERIOD\t2022 \r\nA,AT\t: \r\n');
      expect(rows).toHaveLength(1);
      expect(stats.periodsSeen).toEqual([]);
    });
  });

  describe('a transfer the byte budget cut short', () => {
    const original = process.env.EUROSTAT_BULK_MAX_BYTES;

    afterEach(() => {
      if (original === undefined) delete process.env.EUROSTAT_BULK_MAX_BYTES;
      else process.env.EUROSTAT_BULK_MAX_BYTES = original;
      vi.resetModules();
    });

    /** Budget the header, the first line, and `kept` bytes of the second, which is dropped. */
    const cutAfterFirstLine = async (first: string, second: string, kept = 10) => {
      const header = utf8(`${NAMA_HEADER}\n`);
      const lead = utf8(`${first}\n`);
      const { svc: fresh } = await freshServiceWithBudget(header.length + lead.length + kept, [
        header,
        lead,
        utf8(`${second}\n`),
      ]);
      const dl = await fresh.startDownload(
        'nama_10_gdp',
        [],
        {},
        undefined,
        undefined,
        createMockContext(),
      );
      const rows = await collectRows(dl.rows());
      return { rows, stats: dl.stats };
    };

    it('counts the unflagged cells of the lines it emitted', async () => {
      // France opens the span in 1975, so Germany's bare years are lacked ones; the cut
      // line's bare cells would add 21 more.
      const italy = `A,CP_MEUR,B1GQ,IT${'\t: '.repeat(21)}`;
      const { rows, stats } = await cutAfterFirstLine(`${FR_LINE}\n${DE_LINE}`, italy, 40);
      expect(rows.some((row) => row.geo === 'IT')).toBe(false);
      expect(stats).toMatchObject({
        budgetExceeded: 'bytes',
        rowCount: 42,
        missingCount: 16,
        absentCellCount: 16,
        periodsSeen: YEARS,
      });
      expect(stats.outsideSpans).toBeUndefined();
    });

    it('settles the span over the lines it emitted, never the line it cut', async () => {
      // Germany alone was emitted: its bare years fall before its span. France, cut, would
      // have opened the span in 1975.
      const { stats } = await cutAfterFirstLine(DE_LINE, FR_LINE);
      expect(stats).toMatchObject({
        budgetExceeded: 'bytes',
        rowCount: 21,
        missingCount: 16,
        absentCellCount: 0,
        periodsSeen: ['1991', '1992', '1993', '1994', '1995'],
        outsideSpans: { rowCount: 16 },
      });
    });

    it('counts none from the line it cut', async () => {
      // The cut falls after Germany's 16 bare ":" cells and its 1991 value, so a parsed
      // fragment would add 17 rows and 16 absent cells.
      const kept = DE_LINE.indexOf('1655317.2');
      const { rows, stats } = await cutAfterFirstLine(FR_LINE, DE_LINE, kept);
      expect(rows.every((row) => row.geo === 'FR')).toBe(true);
      expect(stats).toMatchObject({
        budgetExceeded: 'bytes',
        rowCount: 21,
        missingCount: 0,
        absentCellCount: 0,
        periodsSeen: YEARS,
      });
    });
  });
});

/**
 * A filter value the dataset has gets no TSV line when it has no cell in the range, and an
 * unknown one fails the whole request (fault 150), so a sent value no line with an
 * observation carries is a value with no data here (#96). Recorded `nama_10r_2gdp` bodies,
 * PPS_HAB_EU27_2020: since 2020 DE11 publishes every year and NO02 2020–2021; since 2024
 * only DE11 has a line; CH01 has none in either.
 */
describe('EurostatBulkService — filter values with no observation (#96)', () => {
  const fixture = (name: string) =>
    readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
  const SINCE_2020 = fixture('nama-10r-2gdp-de11-no02-ch01-since-2020.tsv');
  const SINCE_2024 = fixture('nama-10r-2gdp-de11-no02-ch01-since-2024.tsv');
  const ORDER = ['freq', 'unit', 'geo'];

  let svc: EurostatBulkService;

  beforeEach(() => {
    vi.clearAllMocks();
    svc = new EurostatBulkService(mockConfig, mockStorage);
  });

  const emptyOf = async (body: string, filters: Record<string, string[]>) => {
    mockBody([utf8(body)]);
    return (await drain(svc, 'nama_10r_2gdp', ORDER, filters)).stats;
  };

  it('names a filtered value with no line in the range', async () => {
    const stats = await emptyOf(SINCE_2020, {
      unit: ['PPS_HAB_EU27_2020'],
      geo: ['DE11', 'NO02', 'CH01'],
    });
    expect(stats.emptyValues).toEqual({ geo: ['CH01'] });
  });

  it('names every value of a dimension that only one value has data for (issue #96 step 2)', async () => {
    const stats = await emptyOf(SINCE_2024, {
      unit: ['PPS_HAB_EU27_2020'],
      geo: ['DE11', 'NO02', 'CH01'],
    });
    expect(stats.rowCount).toBe(1);
    expect(stats.emptyValues).toEqual({ geo: ['NO02', 'CH01'] });
  });

  it('matches values in any case, served under their canonical codes', async () => {
    const stats = await emptyOf(SINCE_2020, { geo: ['de11', 'no02'] });
    expect(stats.emptyValues).toBeUndefined();
  });

  it('reports a value under its key and in the spelling sent, once', async () => {
    const stats = await emptyOf(SINCE_2020, { GEO: ['DE11', 'ch01', 'ch01'] });
    expect(stats.emptyValues).toEqual({ GEO: ['ch01'] });
  });

  it('names nothing for an unfiltered download or a filter whose every value has data', async () => {
    expect((await emptyOf(SINCE_2020, {})).emptyValues).toBeUndefined();
    expect(
      (await emptyOf(SINCE_2020, { unit: ['PPS_HAB_EU27_2020'], geo: ['DE11', 'NO02'] }))
        .emptyValues,
    ).toBeUndefined();
  });

  it('never takes a line of unflagged ":" cells alone for an observation', async () => {
    const bare = `${SINCE_2020}A,PPS_HAB_EU27_2020,CH01\t: \t: \t: \t: \t: \n`;
    const stats = await emptyOf(bare, { geo: ['DE11', 'CH01'] });
    expect(stats.rowCount).toBe(15);
    expect(stats.emptyValues).toEqual({ geo: ['CH01'] });
  });

  it('takes a line of flagged ":" cells for an observation', async () => {
    const flagged = `${SINCE_2020}A,PPS_HAB_EU27_2020,CH01\t: c\t: \t: \t: \t: \n`;
    expect((await emptyOf(flagged, { geo: ['CH01'] })).emptyValues).toBeUndefined();
  });

  describe('a transfer the byte budget cut short', () => {
    const original = process.env.EUROSTAT_BULK_MAX_BYTES;

    afterEach(() => {
      if (original === undefined) delete process.env.EUROSTAT_BULK_MAX_BYTES;
      else process.env.EUROSTAT_BULK_MAX_BYTES = original;
      vi.resetModules();
    });

    it('names no value, since an unread line could carry any of them', async () => {
      const { svc: fresh } = await freshServiceWithBudget(130, [utf8(SINCE_2020)]);
      const dl = await fresh.startDownload(
        'nama_10r_2gdp',
        ORDER,
        { geo: ['DE11', 'NO02'] },
        '2020',
        undefined,
        createMockContext(),
      );
      const rows = await collectRows(dl.rows());
      expect(rows.map((row) => row.geo)).toEqual(['DE11', 'DE11', 'DE11', 'DE11', 'DE11']);
      expect(dl.stats.budgetExceeded).toBe('bytes');
      expect(dl.stats.emptyValues).toBeUndefined();
    });
  });
});

describe('EurostatBulkService — an unavailable SDMX data endpoint (#71)', () => {
  let svc: EurostatBulkService;
  beforeEach(() => {
    // Reset, not clear: a queued `…Once` answer must not leak into the next test.
    vi.mocked(fetchWithTimeout).mockReset();
    vi.useFakeTimers();
    svc = new EurostatBulkService(mockConfig, mockStorage);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The error `fetchWithTimeout` throws for a non-2xx answer, as the framework shapes it. */
  const httpFailure = (status: number, body: string) =>
    new McpError(
      status === 504 ? JsonRpcErrorCode.Timeout : JsonRpcErrorCode.ServiceUnavailable,
      `Fetch failed for http://127.0.0.1/…?…. Status: ${status}`,
      {
        status,
        statusText: 'Upstream Error',
        body,
        ...(status === 501 && { retryable: false }),
        errorSource: 'FetchHttpError',
      },
    );
  /** The error `fetchWithTimeout` throws for a host it cannot reach. */
  const networkFailure = () =>
    new McpError(
      JsonRpcErrorCode.ServiceUnavailable,
      'Network error during fetch GET http://127.0.0.1/…: ECONNREFUSED',
      { originalErrorName: 'TypeError', errorSource: 'FetchNetworkErrorWrapper' },
    );

  /** Settle past the 1 s / 2 s / 4 s backoff (plus jitter) without waiting it out. */
  async function settle<T>(run: Promise<T>): Promise<T | McpError> {
    const outcome = run.then(
      (value) => value,
      (error: unknown) => error as McpError,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    return outcome;
  }
  const start = (ctx = createMockContext()) =>
    svc.startDownload('nama_10_gdp', [], {}, undefined, undefined, ctx);

  it.each([
    ['a plain-text 503', 503, 'Service Unavailable'],
    ['an HTML 503 page', 503, '<!DOCTYPE html><html><body><h1>503</h1></body></html>'],
    ['a 502 carrying an XML body with no fault code', 502, '<error>Bad Gateway</error>'],
    ['a 504 gateway timeout', 504, 'Gateway Timeout'],
  ])('retries %s, then fails as a retryable upstream_fault', async (_label, status, body) => {
    vi.mocked(fetchWithTimeout).mockRejectedValue(httpFailure(status, body));
    const err = (await settle(start())) as McpError;
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({
      reason: 'upstream_fault',
      retryable: true,
      status,
      datasetCode: 'nama_10_gdp',
    });
    expect(err.message).toContain('SDMX data endpoint');
    expect(err.message).toContain(`HTTP ${status}`);
    expect(err.message).toContain('failed after 4 attempts');
    expect(err.message).not.toContain('returned a fault');
    expect(fetchWithTimeout).toHaveBeenCalledTimes(4);
  });

  it('retries a host it cannot reach, then fails as a retryable upstream_fault', async () => {
    vi.mocked(fetchWithTimeout).mockRejectedValue(networkFailure());
    const err = (await settle(start())) as McpError;
    expect(err.data).toMatchObject({ reason: 'upstream_fault', retryable: true });
    expect(err.message).toContain('could not be reached');
    expect(fetchWithTimeout).toHaveBeenCalledTimes(4);
  });

  it('streams the download when the endpoint recovers inside the retry budget', async () => {
    vi.mocked(fetchWithTimeout)
      .mockRejectedValueOnce(httpFailure(503, 'Service Unavailable'))
      .mockRejectedValueOnce(networkFailure())
      .mockResolvedValueOnce(responseOf([utf8(NAMA_TSV)]));
    const dl = (await settle(start())) as Awaited<ReturnType<typeof start>>;
    const rows: BulkRow[] = [];
    for await (const row of dl.rows()) rows.push(row);
    expect(rows).toHaveLength(6);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(3);
  });

  it('marks a 501 not retryable, on one attempt', async () => {
    vi.mocked(fetchWithTimeout).mockRejectedValue(httpFailure(501, 'Not Implemented'));
    const err = (await settle(start())) as McpError;
    expect(err.data).toMatchObject({ reason: 'upstream_fault', retryable: false, status: 501 });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it.each([
    [403, 1, false],
    [422, 1, false],
    [429, 4, true],
    [408, 4, true],
  ])('classifies HTTP %i with an HTML error page', async (status, attempts, retryable) => {
    vi.mocked(fetchWithTimeout).mockRejectedValue(httpFailure(status, '<html>Refusal</html>'));
    const err = (await settle(start())) as McpError;
    expect(fetchWithTimeout).toHaveBeenCalledTimes(attempts);
    expect(err.data).toMatchObject({ reason: 'upstream_fault', status, retryable });
    expect(err.message).toContain(`HTTP ${status}`);
  });

  it('keeps a modeled SOAP fault on a 5xx as that fault, on one attempt', async () => {
    vi.mocked(fetchWithTimeout).mockRejectedValue(httpFailure(500, FAULT_150));
    const err = (await settle(start())) as McpError;
    expect(err.data).toMatchObject({ reason: 'invalid_dimension', faultcode: '150' });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  /**
   * The ticket is retryable by the caller, and the retry loop's predicate reads `retryable`
   * through the framework default: only the outage check in front of it keeps a ticket the
   * loop sees, one inside a non-2xx answer, from being resent (#106).
   */
  it('keeps a queue ticket on a 5xx as async_queued, on one attempt, though it is retryable', async () => {
    vi.mocked(fetchWithTimeout).mockRejectedValue(httpFailure(503, QUEUE_TICKET));
    const err = (await settle(start())) as McpError;
    expect(err.message).toBe(
      'Eurostat is preparing the extraction of "nama_10_gdp" in the background and has not served it yet: the SDMX endpoint answered with a "SUBMITTED" queue ticket instead of data.',
    );
    expect(err.data).toEqual({
      reason: 'async_queued',
      datasetCode: 'nama_10_gdp',
      retryable: true,
    });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('keeps an unmodeled fault on a 4xx as a non-retryable-flagged upstream_fault, on one attempt (characterization)', async () => {
    vi.mocked(fetchWithTimeout).mockRejectedValue(httpFailure(400, FAULT_UNKNOWN));
    const err = (await settle(start())) as McpError;
    expect(err.data).toMatchObject({ reason: 'upstream_fault', faultcode: '999' });
    expect((err.data as { retryable?: boolean }).retryable).toBeUndefined();
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('leaves a request timeout as thrown, on one attempt (characterization)', async () => {
    const timedOut = new McpError(JsonRpcErrorCode.Timeout, 'fetch GET … timed out.', {
      errorSource: 'FetchTimeout',
    });
    vi.mocked(fetchWithTimeout).mockRejectedValue(timedOut);
    const err = await settle(start());
    expect(err).toBe(timedOut);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('leaves a cancelled download that saw a 503 as the caller’s outcome, not an outage', async () => {
    const controller = new AbortController();
    vi.mocked(fetchWithTimeout).mockImplementation(async () => {
      controller.abort();
      throw httpFailure(503, 'Service Unavailable');
    });
    const err = (await settle(start(createMockContext({ signal: controller.signal })))) as McpError;
    expect((err.data as { reason?: string } | undefined)?.reason).not.toBe('upstream_fault');
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });
});

/**
 * `EUROSTAT_BULK_TIMEOUT_MS` is one time budget per call (#108): every attempt, every backoff,
 * the body and whatever pulls it, counted from the call's start. Each test runs on fake timers
 * with the budget the only timer armed, and checks the call is still open 1 ms before the
 * budget's end and settled at it, so the outcome is the budget's.
 */
describe('EurostatBulkService — the time budget (#72, #108)', () => {
  const BUDGET_MS = 55_000;

  beforeEach(async () => {
    vi.useFakeTimers();
    const actual = await vi.importActual<typeof import('@cyanheads/mcp-ts-core/utils')>(
      '@cyanheads/mcp-ts-core/utils',
    );
    vi.mocked(fetchWithTimeout).mockImplementation(actual.fetchWithTimeout);
    vi.spyOn(serverConfig, 'getServerConfig').mockReturnValue({
      ...serverConfig.getServerConfig(),
      bulkTimeoutMs: BUDGET_MS,
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /**
   * A fetch whose body sends `chunks`, then stalls until the request is aborted, erroring
   * with the abort's reason as a real body does. `requests` records each request.
   */
  function stallingFetch(chunks: string[], requests: Request[] = []) {
    return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const request = new Request(url, init);
      requests.push(request);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(utf8(chunk));
            request.signal.addEventListener(
              'abort',
              () => controller.error(request.signal.reason),
              { once: true },
            );
          },
        }),
      );
    });
  }

  /** Start a download and drain it, tracking when the call settles. */
  function track(
    startedAt?: number,
    request: { filters?: Record<string, string[]>; order?: string[] } = {},
  ) {
    const state: { rows: BulkRow[]; settled: boolean; stats?: BulkStats } = {
      rows: [],
      settled: false,
    };
    const outcome = new EurostatBulkService(mockConfig, mockStorage)
      .startDownload(
        'x',
        request.order ?? [],
        request.filters ?? {},
        undefined,
        undefined,
        createMockContext(),
        startedAt,
      )
      .then(async (download) => {
        state.stats = download.stats;
        for await (const row of download.rows()) state.rows.push(row);
        return download.stats;
      })
      .catch((error: unknown) => error as McpError)
      .finally(() => {
        state.settled = true;
      });
    return { outcome, state };
  }

  const HEADER = 'freq,geo\\TIME_PERIOD\t2023 \t2024 \n';

  it('keeps the rows that streamed before the budget ran out, as a prefix', async () => {
    const requests: Request[] = [];
    const chunks = [HEADER, 'A,AT\t1.0 \t2.0 \n', 'A,DE\t: \t4.0 \n', 'A,FR\t5.0 '];
    vi.stubGlobal('fetch', stallingFetch(chunks, requests));
    const { outcome, state } = track(undefined, {
      order: ['freq', 'geo'],
      filters: { geo: ['AT', 'DE', 'IT'] },
    });

    await vi.advanceTimersByTimeAsync(BUDGET_MS - 1);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.settled).toBe(true);

    expect(await outcome).toBe(state.stats);
    // The FR line was cut mid-line, so it is dropped rather than parsed.
    expect(state.rows.map((row) => [row.geo, row.time, row.obs_value])).toEqual([
      ['AT', '2023', 1],
      ['AT', '2024', 2],
      ['DE', '2023', null],
      ['DE', '2024', 4],
    ]);
    expect(state.stats).toEqual({
      absentCellCount: 1,
      budgetExceeded: 'time',
      bytesRead: utf8(chunks.join('')).length,
      compressed: false,
      missingCount: 1,
      observedGeoByPeriod: [new Set(['AT']), new Set(['AT', 'DE'])],
      periodsSeen: ['2023', '2024'],
      rowCount: 4,
    });
    // IT has no line in the prefix, but the unread body could hold one: emptyValues stays unset.
    expect(state.stats?.emptyValues).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['a header cut short', ['freq,geo\\TIME_PER']],
    ['a header and no complete row', [HEADER, 'A,AT\t1.0']],
  ])('fails as retry_deadline_exceeded when the budget runs out on %s', async (_label, chunks) => {
    vi.stubGlobal('fetch', stallingFetch(chunks));
    const { outcome, state } = track();

    await vi.advanceTimersByTimeAsync(BUDGET_MS - 1);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const error = (await outcome) as McpError;
    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', deadlineMs: BUDGET_MS, elapsedMs: BUDGET_MS },
    });
    expect(error.message).toContain('"x"');
    expect(state.rows).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails a request that never answers at the budget, on one attempt (characterization)', async () => {
    const fetchMock = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { outcome, state } = track();

    await vi.advanceTimersByTimeAsync(BUDGET_MS - 1);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', deadlineMs: BUDGET_MS, elapsedMs: BUDGET_MS },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('counts the budget from the call’s start, so time spent before the request comes out of it', async () => {
    vi.stubGlobal('fetch', stallingFetch([HEADER, 'A,AT\t1.0 \t2.0 \n']));
    // A structure read already took 20 s of this call.
    const { outcome, state } = track(Date.now() - 20_000);

    await vi.advanceTimersByTimeAsync(BUDGET_MS - 20_000 - 1);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toMatchObject({ budgetExceeded: 'time', rowCount: 2 });
  });

  it('reports the budget and the time since the call’s start when the request never answers', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      ),
    );
    const { outcome, state } = track(Date.now() - 20_000);

    await vi.advanceTimersByTimeAsync(BUDGET_MS - 20_000 - 1);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    // The retry clock ran for 35 s; the caller is told about the whole call's 55 s.
    expect(await outcome).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', deadlineMs: BUDGET_MS, elapsedMs: BUDGET_MS },
    });
  });

  it('sends nothing once the budget is spent', async () => {
    const fetchMock = stallingFetch([HEADER, 'A,AT\t1.0 \t2.0 \n']);
    vi.stubGlobal('fetch', fetchMock);
    const { outcome } = track(Date.now() - BUDGET_MS);

    expect(await outcome).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', deadlineMs: BUDGET_MS, elapsedMs: BUDGET_MS },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('spends one budget across a failed attempt, its backoff, and the next attempt’s body', async () => {
    const requests: Request[] = [];
    const stalling = stallingFetch([HEADER, 'A,AT\t1.0 \t2.0 \n'], requests);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (requests.length > 0) return stalling(url, init);
        requests.push(new Request(url, init));
        await new Promise<void>((resolve) => setTimeout(resolve, 20_000));
        return new Response('Unavailable', { status: 503 });
      }),
    );
    const { outcome, state } = track();

    await vi.advanceTimersByTimeAsync(BUDGET_MS - 1);
    expect(state.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toMatchObject({ budgetExceeded: 'time', rowCount: 2 });
    // The 503 was retried once; the stream that followed was never retried.
    expect(requests).toHaveLength(2);
    expect(requests[1]?.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cuts a gzip body while a slow consumer, not the wire, sets the pace', async () => {
    /**
     * 711 KB on the wire, 1.8 MB decoded: far past what the decompressor reads ahead of its
     * consumer (about 200 KB of wire on Node), so the wire is still open when the budget ends.
     * The values are spread so the body does not compress to almost nothing.
     */
    const LINES = 120_000;
    const plain = utf8(
      `geo\\TIME_PERIOD\t2024 \n${Array.from({ length: LINES }, (_, i) => `G${i + 1}\t${((i + 1) * 2654435761) % 1000003} \n`).join('')}`,
    );
    const wire = gzipSync(plain);
    const requests: Request[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const request = new Request(url, init);
        requests.push(request);
        let at = 0;
        // Pulled, so the wire is read only as fast as the rows are taken.
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              request.signal.addEventListener(
                'abort',
                () => controller.error(request.signal.reason),
                { once: true },
              );
            },
            pull(controller) {
              if (at >= wire.length) return controller.close();
              controller.enqueue(wire.subarray(at, at + 16_384));
              at += 16_384;
            },
          }),
        );
      }),
    );
    const startedAt = Date.now();
    const download = await new EurostatBulkService(mockConfig, mockStorage).startDownload(
      'x',
      [],
      {},
      undefined,
      undefined,
      createMockContext(),
    );
    const rows: BulkRow[] = [];
    // Staging costs 85 ms per 100 rows, so all 120,000 would take 102 s.
    for await (const row of download.rows()) {
      rows.push(row);
      if (rows.length % 100 === 0) await vi.advanceTimersByTimeAsync(85);
    }

    expect(download.stats).toMatchObject({ budgetExceeded: 'time', compressed: true });
    /**
     * Rows the decompressor had already decoded still arrive after the cut, at this test's
     * slow staging rate, so the read ends some seconds past the budget, and well short of
     * the 102 s the whole body takes.
     */
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(BUDGET_MS);
    expect(Date.now() - startedAt).toBeLessThan(90_000);
    expect(rows.length).toBe(download.stats.rowCount);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(LINES);
    // A prefix in body order, nothing skipped and nothing cut: row i is line i, whole.
    expect(rows.map((row) => row.geo)).toEqual(
      Array.from({ length: rows.length }, (_, i) => `G${i + 1}`),
    );
    expect(rows.at(-1)?.obs_value).toBe((rows.length * 2654435761) % 1000003);
    expect(download.stats.bytesRead).toBeLessThan(plain.length);
    expect(requests[0]?.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cuts a body the runtime already holds whole, which an abort no longer errors', async () => {
    // Bun keeps serving a response body that has fully arrived after its request is aborted.
    const lines = Array.from({ length: 50 }, (_, i) => `A,G${i + 1}\t${i + 1}.0 \t: \n`);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                for (const chunk of [HEADER, ...lines]) controller.enqueue(utf8(chunk));
                controller.close();
              },
            }),
          ),
      ),
    );
    const download = await new EurostatBulkService(mockConfig, mockStorage).startDownload(
      'x',
      [],
      {},
      undefined,
      undefined,
      createMockContext(),
    );
    const rows: BulkRow[] = [];
    // Staging takes 2 s a line (two rows), so the budget runs out during line 28.
    for await (const row of download.rows()) {
      rows.push(row);
      await vi.advanceTimersByTimeAsync(1_000);
    }

    expect(download.stats).toMatchObject({ budgetExceeded: 'time', rowCount: 56 });
    expect(rows.at(-1)).toMatchObject({ geo: 'G28', time: '2024' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['before the header', ['freq,geo\\TIME_PER'], 0],
    ['after a row', [HEADER, 'A,AT\t1.0 \t2.0 \n'], 2],
  ])('names the dataset when the body breaks off %s', async (_label, chunks, rowsBefore) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                for (const chunk of chunks) controller.enqueue(utf8(chunk));
              },
              pull(controller) {
                controller.error(new TypeError('terminated'));
              },
            }),
          ),
      ),
    );
    const { outcome, state } = track();
    const error = (await outcome) as McpError;

    expect(error).toBeInstanceOf(McpError);
    // A transport failure mid-body is an outage: a later call can succeed.
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: {
        reason: 'upstream_fault',
        datasetCode: 'x',
        bytesRead: utf8(chunks.join('')).length,
        retryable: true,
      },
    });
    expect(error.message).toContain('broke off the body of "x"');
    expect(state.rows).toHaveLength(rowsBefore);
  });

  it('cancels a streaming body as the caller outcome and never retries', async () => {
    const requests: Request[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const request = new Request(url, init);
        requests.push(request);
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(utf8('geo\\TIME_PERIOD\t2024 \nDE\t42 \n'));
              request.signal.addEventListener(
                'abort',
                () => controller.error(request.signal.reason),
                { once: true },
              );
            },
          }),
        );
      }),
    );
    const controller = new AbortController();
    const download = await new EurostatBulkService(mockConfig, mockStorage).startDownload(
      'x',
      [],
      {},
      undefined,
      undefined,
      createMockContext({ signal: controller.signal }),
    );
    const outcome = collectRows(download.rows()).catch((error: unknown) => error);
    controller.abort();
    expect(await outcome).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(requests).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a cancellation landing at the budget’s end a cancellation, never a prefix', async () => {
    vi.stubGlobal('fetch', stallingFetch([HEADER, 'A,AT\t1.0 \t2.0 \n']));
    const controller = new AbortController();
    // Armed before the download's own timer, so it fires first at the same instant.
    setTimeout(() => controller.abort(), BUDGET_MS);
    const download = await new EurostatBulkService(mockConfig, mockStorage).startDownload(
      'x',
      [],
      {},
      undefined,
      undefined,
      createMockContext({ signal: controller.signal }),
    );
    const outcome = collectRows(download.rows()).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(BUDGET_MS);

    expect(await outcome).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(download.stats).toMatchObject({ budgetExceeded: false, rowCount: 2 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never reads the budget as spent for a cancelled call whose body is already held whole', async () => {
    // An abort cannot error a body held whole: only the clock check between chunks sees it.
    const lines = Array.from({ length: 50 }, (_, i) => `A,G${i + 1}\t${i + 1}.0 \t: \n`);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                for (const chunk of [HEADER, ...lines]) controller.enqueue(utf8(chunk));
                controller.close();
              },
            }),
          ),
      ),
    );
    const controller = new AbortController();
    const download = await new EurostatBulkService(mockConfig, mockStorage).startDownload(
      'x',
      [],
      {},
      undefined,
      undefined,
      createMockContext({ signal: controller.signal }),
    );
    let rowsRead = 0;
    for await (const _row of download.rows()) {
      rowsRead += 1;
      if (rowsRead === 2) {
        await vi.advanceTimersByTimeAsync(BUDGET_MS);
        controller.abort();
      }
    }

    expect(download.stats.budgetExceeded).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tracks stats.hasDefinitionDiffersFlag for OBS_FLAG containing d without matching non-d or CONF_STATUS (#139)', async () => {
    const svc = new EurostatBulkService(mockConfig, mockStorage);
    const ctx = createMockContext();

    // Flagged cell with `bd` sets hasDefinitionDiffersFlag
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(
      new Response('freq,geo\\TIME_PERIOD\t2020 \t2021 \nA,ES11\t12.0 \t11.6 bd@C\n', {
        status: 200,
      }),
    );
    const withD = await svc.startDownload('lfst_r_lfu3rt', [], {}, undefined, undefined, ctx);
    for await (const _row of withD.rows()) {
      // drain
    }
    expect(withD.stats.hasDefinitionDiffersFlag).toBe(true);

    // Non-d flags (`p`, `@C`) leave hasDefinitionDiffersFlag omitted
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(
      new Response('freq,geo\\TIME_PERIOD\t2020 \t2021 \nA,DE\t10.0 p\t: @C\n', { status: 200 }),
    );
    const withoutD = await svc.startDownload('nama_10_gdp', [], {}, undefined, undefined, ctx);
    for await (const _row of withoutD.rows()) {
      // drain
    }
    expect(withoutD.stats.hasDefinitionDiffersFlag).toBeUndefined();
  });

  it('tracks stats.observedGeoByPeriod for observed cells only, omitting unflagged ":" rows, non-geo datasets, and unread budget suffixes (#134)', async () => {
    const svc = new EurostatBulkService(mockConfig, mockStorage);
    const ctx = createMockContext();

    // 1. Observed cells (number, flagged ":", confidential "@C") recorded per period; unflagged ":" ignored
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(
      new Response(
        [
          'freq,geo\\TIME_PERIOD\t2018 \t2019 ',
          'A,NL11\t10.0 \t11.0 ',
          'A,NL31\t3.4 \t: ',
          'A,NL33\t: p\t: ',
          'A,NL35\t: \t2.9 @C',
          'A,PT16\t: \t: ',
        ].join('\n'),
        { status: 200 },
      ),
    );
    const withGeo = await svc.startDownload('lfst_r_lfu3rt', [], {}, undefined, undefined, ctx);
    for await (const _row of withGeo.rows()) {
      // drain
    }
    expect(withGeo.stats.observedGeoByPeriod?.map((s) => [...s].sort())).toEqual([
      ['NL11', 'NL31', 'NL33'],
      ['NL11', 'NL35'],
    ]);

    // 2. Non-geo dataset omits observedGeoByPeriod
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(
      new Response('freq,cities\\TIME_PERIOD\t2023 \nA,DE1001V\t100 \n', { status: 200 }),
    );
    const noGeo = await svc.startDownload('urb_cpop1', [], {}, undefined, undefined, ctx);
    for await (const _row of noGeo.rows()) {
      // drain
    }
    expect(noGeo.stats.observedGeoByPeriod).toBeUndefined();

    // 3. Budget cut records only emitted prefix lines
    const prefix = 'freq,geo\\TIME_PERIOD\t2023 \nA,HR02\t100 \n';
    const full = `${prefix}A,HR04\t200 \n`;
    vi.spyOn(serverConfig, 'getServerConfig').mockReturnValue({
      ...serverConfig.getServerConfig(),
      bulkMaxBytes: prefix.length + 5,
    });
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(new Response(full, { status: 200 }));
    const cut = await svc.startDownload('demo_r_d2jan', [], {}, undefined, undefined, ctx);
    for await (const _row of cut.rows()) {
      // drain
    }
    expect(cut.stats.budgetExceeded).toBe('bytes');
    expect(cut.stats.observedGeoByPeriod?.map((s) => [...s].sort())).toEqual([['HR02']]);
  });
});

describe('init/accessor', () => {
  it('throws a directed error when the accessor runs before init', async () => {
    vi.resetModules();
    const mod = await import('@/services/eurostat-bulk/eurostat-bulk-service.js');
    expect(() => mod.getEurostatBulkService()).toThrow(/not initialized/);
  });

  it('returns the service after init', () => {
    initEurostatBulkService(mockConfig, mockStorage);
    expect(getEurostatBulkService()).toBeInstanceOf(EurostatBulkService);
  });
});

// ---------------------------------------------------------------------------
// Budget-test scaffolding
// ---------------------------------------------------------------------------

/**
 * Build a service against a freshly-parsed config so `EUROSTAT_BULK_MAX_BYTES`
 * takes effect — `getServerConfig` memoizes on first read.
 *
 * The response body hands out one chunk per pull, and `delivered` reports how
 * many were ever asked for. That count is what separates "stopped the transfer"
 * from "read the whole body and then reported a number": a budget enforced after
 * the fact still pulls every chunk.
 */
async function freshServiceWithBudget(
  maxBytes: number,
  chunks: Uint8Array[],
): Promise<{ delivered: () => number; svc: EurostatBulkService }> {
  process.env.EUROSTAT_BULK_MAX_BYTES = String(maxBytes);
  vi.resetModules();

  const utils = await import('@cyanheads/mcp-ts-core/utils');
  const mod = await import('@/services/eurostat-bulk/eurostat-bulk-service.js');

  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) controller.close();
      else controller.enqueue(chunks[index++] as Uint8Array);
    },
  });
  vi.mocked(utils.fetchWithTimeout).mockResolvedValue(new Response(body, { status: 200 }));

  return {
    delivered: () => index,
    svc: new mod.EurostatBulkService(mockConfig, mockStorage),
  };
}
