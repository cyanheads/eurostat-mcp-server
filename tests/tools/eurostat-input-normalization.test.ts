/**
 * @fileoverview Data-tool input normalization through the contract runner and real services.
 * @module tests/tools/eurostat-input-normalization.test
 */

import { readFileSync } from 'node:fs';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurostatDataframeDescribe } from '@/mcp-server/tools/definitions/eurostat-dataframe-describe.tool.js';
import { eurostatDataframeDrop } from '@/mcp-server/tools/definitions/eurostat-dataframe-drop.tool.js';
import { eurostatDataframeQuery } from '@/mcp-server/tools/definitions/eurostat-dataframe-query.tool.js';
import { eurostatDownloadDataset } from '@/mcp-server/tools/definitions/eurostat-download-dataset.tool.js';
import { eurostatGetDimensionValues } from '@/mcp-server/tools/definitions/eurostat-get-dimension-values.tool.js';
import { eurostatQueryDataset } from '@/mcp-server/tools/definitions/eurostat-query-dataset.tool.js';
import { setCanvas } from '@/services/canvas-accessor.js';
import { initEurostatBulkService } from '@/services/eurostat-bulk/eurostat-bulk-service.js';
import { initEurostatDataService } from '@/services/eurostat-data/eurostat-data-service.js';
import {
  comextFixture,
  json,
  type RoutedRequest,
  routeOf,
  soapFault,
  tsv,
  xml,
} from '../helpers/comext-fixtures.js';
import { withRealCanvas } from '../helpers/real-canvas.js';

const fixture = (name: string) =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
const requests: RoutedRequest[] = [];
const DE_FR = 'nama-10-gdp-de-fr-1975-to-1995';
const notices = ['Applied Eurostat geo code EL for GR.', 'Applied Eurostat geo code UK for GB.'];

beforeEach(() => {
  requests.length = 0;
  initEurostatBulkService({} as never, {} as never);
  initEurostatDataService({} as never, {} as never);
  setCanvas(undefined);
  vi.stubGlobal('fetch', async (input: unknown) => {
    const request = routeOf(input);
    requests.push(request);
    const { code, route, host, url } = request;
    const dataset = code.toLowerCase();
    if (route === 'datastructure') {
      if (host === 'comext') return xml(comextFixture('ds-045409-datastructure.xml'));
      if (dataset === 'tps00001') return xml(fixture('tps00001-datastructure.xml'));
      if (dataset === 'migr_pop1ctz') {
        return xml(fixture('nama-10-gdp-datastructure.xml').replaceAll('na_item', 'citizen'));
      }
      if (dataset === 'cei_gsr020') {
        return xml(fixture('nama-10-gdp-datastructure.xml').replaceAll('na_item', 'rawmat'));
      }
      if (dataset === 'gloe_crm_ps') {
        return xml(fixture('nama-10-gdp-datastructure.xml').replaceAll('na_item', 'product'));
      }
      return xml(fixture('nama-10-gdp-datastructure.xml'));
    }
    if (route === 'statistics') {
      if (url.searchParams.get('geo') === ',,') return json(fixture('no-results-reply.json'));
      if (host === 'comext') {
        return json(
          comextFixture('ds-045409-a-de-us-2204-and-2204-21-since-2024.json')
            .replaceAll('"DE"', '"GR"')
            .replaceAll('"US"', '"GB"')
            .replaceAll('"2204"', '"01012100"')
            .replace(/"Germany \(incl\.[^"]+"/, '"Greece"')
            .replace(/"United States \(incl\.[^"]+"/, '"United Kingdom"')
            .replace(/"Wine of fresh grapes[^"]+"/, '"Purebred breeding horses"'),
        );
      }
      if (dataset === 'cei_gsr020') return json(fixture('cei-gsr020-rawmat-gr.json'));
      if (dataset === 'gloe_crm_ps') {
        return json(
          fixture('cei-gsr020-rawmat-gr.json')
            .replaceAll('"rawmat"', '"product"')
            .replace('"Raw materials"', '"Products"'),
        );
      }
      if (dataset === 'migr_pop1ctz') {
        return json(
          fixture(`${DE_FR}.json`)
            .replaceAll('"geo"', '"citizen"')
            .replace('"Geopolitical entity (reporting)"', '"Country of citizenship"')
            .replaceAll('"DE"', '"EL"')
            .replaceAll('"FR"', '"IT"')
            .replace('"Germany"', '"Greece"')
            .replace('"France"', '"Italy"'),
        );
      }
      if (url.searchParams.getAll('GEO').includes('EL')) {
        return json(
          fixture(`${DE_FR}.json`)
            .replaceAll('"DE"', '"EL"')
            .replaceAll('"FR"', '"UK"')
            .replace('"Germany"', '"Greece"')
            .replace('"France"', '"United Kingdom"'),
        );
      }
      if (url.searchParams.getAll('geo').includes('UK')) {
        return json(
          fixture(`${DE_FR}.json`)
            .replaceAll('"DE"', '"UK"')
            .replace('"Germany"', '"United Kingdom"'),
        );
      }
      if (url.searchParams.getAll('geo').includes('GR30')) {
        return json(
          fixture(`${DE_FR}.json`)
            .replaceAll('"DE"', '"GR30"')
            .replace('"Germany"', '"Literal GR30"'),
        );
      }
      return json(fixture(`${DE_FR}.json`));
    }
    if (route === 'data') {
      const path = decodeURIComponent(url.pathname);
      if (path.endsWith('.,,')) {
        return xml(soapFault('150', 'INVALID_QUERY_DIMENSION_VALUE: GEO=,,'), 400);
      }
      if (host === 'comext') {
        return tsv(
          comextFixture('ds-045409-a-de-us-220421-since-2024.tsv').replace(
            'A,DE,US,220421,',
            'A,GR,GB,01012100,',
          ),
        );
      }
      if (dataset === 'tps00001') return tsv(fixture('tps00001-el-de.tsv'));
      if (dataset === 'migr_pop1ctz') {
        return tsv(
          fixture(`${DE_FR}.tsv`)
            .replace('na_item', 'citizen')
            .replace(',B1GQ,DE\t', ',EL,DE\t')
            .replace(',B1GQ,FR\t', ',IT,DE\t'),
        );
      }
      if (dataset === 'cei_gsr020') {
        return tsv('freq,unit,rawmat,geo\\TIME_PERIOD\t2022 \nA,PC,GR,EU27_2020\t1 \n');
      }
      if (dataset === 'gloe_crm_ps') {
        return tsv('freq,unit,product,geo\\TIME_PERIOD\t2022 \nA,PC,GR,EU27_2020\t1 \n');
      }
      if (path.endsWith('.EL+UK')) {
        return tsv(fixture(`${DE_FR}.tsv`).replace(',DE\t', ',EL\t').replace(',FR\t', ',UK\t'));
      }
      if (path.endsWith('.UK+fr')) {
        return tsv(fixture(`${DE_FR}.tsv`).replace(',DE\t', ',UK\t'));
      }
      if (path.endsWith('.GR30')) {
        return tsv(fixture(`${DE_FR}.tsv`).replace(',DE\t', ',GR30\t'));
      }
      return tsv(fixture(`${DE_FR}.tsv`));
    }
    throw new Error(`Unexpected upstream path: ${url.pathname}`);
  });
});

afterEach(() => vi.unstubAllGlobals());

const dataTools = [
  { tool: eurostatQueryDataset, echo: 'appliedFilters', route: 'statistics' },
  { tool: eurostatDownloadDataset, echo: 'appliedQuery', route: 'data' },
] as const;

const rendered = (result: Awaited<ReturnType<typeof runToolContract>>) =>
  result.content.map((block) => ('text' in block ? block.text : '')).join('\n');

describe.each(dataTools)('$tool.name input normalization', ({ tool, echo, route }) => {
  const dataRequest = () => requests.findLast((request) => request.route === route);
  const mainFilters = { freq: ['A'], unit: ['CP_MEUR'], na_item: ['B1GQ'] };

  it('attaches a distinct notice for each main geo rewrite and echoes canonical codes', async () => {
    const result = await runToolContract(tool, {
      dataset_code: 'nama_10_gdp',
      filters: { ...mainFilters, GEO: ['GR, GB'] },
      since_period: '1975',
      until_period: '1995',
      preview_limit: 1,
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      [echo]: { filters: { ...mainFilters, GEO: ['EL', 'UK'] } },
      observations: [expect.anything()],
    });
    for (const notice of notices) {
      expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(notice) });
      expect(rendered(result)).toContain(notice);
    }
    if (route === 'statistics') {
      expect(dataRequest()?.url.searchParams.getAll('GEO')).toEqual(['EL', 'UK']);
    } else {
      expect(decodeURIComponent(dataRequest()?.url.pathname ?? '')).toMatch(/\.EL\+UK$/);
    }
  });

  it('rewrites lowercase geo aliases while preserving non-aliased lowercase codes (#127)', async () => {
    const gbFr = await runToolContract(tool, {
      dataset_code: 'nama_10_gdp',
      filters: { ...mainFilters, geo: ['gb', 'fr'] },
      since_period: '1975',
      until_period: '1995',
      preview_limit: 1,
    });
    expect(gbFr.isError).not.toBe(true);
    expect(gbFr.structuredContent).toMatchObject({
      [echo]: { filters: { ...mainFilters, geo: ['UK', 'fr'] } },
      notice: expect.stringContaining('Applied Eurostat geo code UK for gb.'),
    });
    expect(rendered(gbFr)).toContain('Applied Eurostat geo code UK for gb.');
    if (route === 'statistics') {
      expect(dataRequest()?.url.searchParams.getAll('geo')).toEqual(['UK', 'fr']);
    } else {
      expect(decodeURIComponent(dataRequest()?.url.pathname ?? '')).toMatch(/\.UK\+fr$/);
    }

    const grDe = await runToolContract(tool, {
      dataset_code: 'tps00001',
      filters: { freq: ['A'], indic_de: ['JAN'], GEO: ['gr+de'] },
      since_period: '2024',
      until_period: '2026',
    });
    expect(grDe.isError).not.toBe(true);
    expect(grDe.structuredContent).toMatchObject({
      [echo]: { filters: { freq: ['A'], indic_de: ['JAN'], GEO: ['EL', 'de'] } },
      notice: expect.stringContaining('Applied Eurostat geo code EL for gr.'),
    });
    expect(rendered(grDe)).toContain('Applied Eurostat geo code EL for gr.');
    if (route === 'statistics') {
      expect(dataRequest()?.url.searchParams.getAll('GEO')).toEqual(['EL', 'de']);
    } else {
      expect(decodeURIComponent(dataRequest()?.url.pathname ?? '')).toMatch(/\.EL\+de$/);
    }
  });

  it('rewrites GR in non-geo geographic dimensions like citizen in any key or value case (#127)', async () => {
    const upper = await runToolContract(tool, {
      dataset_code: 'migr_pop1ctz',
      filters: { freq: ['A'], unit: ['CP_MEUR'], citizen: ['GR', 'IT'] },
      since_period: '1975',
      until_period: '1995',
    });
    expect(upper.isError).not.toBe(true);
    expect(upper.structuredContent).toMatchObject({
      [echo]: { filters: { freq: ['A'], unit: ['CP_MEUR'], citizen: ['EL', 'IT'] } },
      notice: expect.stringContaining('Applied Eurostat citizen code EL for GR.'),
    });
    expect(rendered(upper)).toContain('Applied Eurostat citizen code EL for GR.');
    if (route === 'statistics') {
      expect(dataRequest()?.url.searchParams.getAll('citizen')).toEqual(['EL', 'IT']);
    } else {
      expect(decodeURIComponent(dataRequest()?.url.pathname ?? '')).toContain('.EL+IT.');
    }

    const mixed = await runToolContract(tool, {
      dataset_code: 'migr_pop1ctz',
      filters: { freq: ['A'], unit: ['CP_MEUR'], Citizen: ['gr,it'] },
      since_period: '1975',
      until_period: '1995',
    });
    expect(mixed.isError).not.toBe(true);
    expect(mixed.structuredContent).toMatchObject({
      [echo]: { filters: { freq: ['A'], unit: ['CP_MEUR'], Citizen: ['EL', 'it'] } },
      notice: expect.stringContaining('Applied Eurostat citizen code EL for gr.'),
    });
    expect(rendered(mixed)).toContain('Applied Eurostat citizen code EL for gr.');
    if (route === 'statistics') {
      expect(dataRequest()?.url.searchParams.getAll('Citizen')).toEqual(['EL', 'it']);
    } else {
      expect(decodeURIComponent(dataRequest()?.url.pathname ?? '')).toContain('.EL+it.');
    }
  });

  it('keeps non-geographic GR codes and prefixed geo filter codes literal with no rewrite notice (#127)', async () => {
    for (const [datasetCode, dim] of [
      ['cei_gsr020', 'rawmat'],
      ['gloe_crm_ps', 'product'],
    ] as const) {
      const result = await runToolContract(tool, {
        dataset_code: datasetCode,
        filters: { [dim]: ['GR'] },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        [echo]: { filters: { [dim]: ['GR'] } },
      });
      expect(rendered(result)).not.toContain('Applied Eurostat');
      if (route === 'statistics') {
        expect(dataRequest()?.url.searchParams.getAll(dim)).toEqual(['GR']);
      } else {
        expect(decodeURIComponent(dataRequest()?.url.pathname ?? '')).toContain('.GR.');
      }
    }

    const prefixed = await runToolContract(tool, {
      dataset_code: 'nama_10_gdp',
      filters: { ...mainFilters, geo: ['GR30'] },
      since_period: '1975',
      until_period: '1995',
    });
    expect(prefixed.isError).not.toBe(true);
    expect(prefixed.structuredContent).toMatchObject({
      [echo]: { filters: { ...mainFilters, geo: ['GR30'] } },
    });
    expect(rendered(prefixed)).not.toContain('Applied Eurostat');
    if (route === 'statistics') {
      expect(dataRequest()?.url.searchParams.getAll('geo')).toEqual(['GR30']);
    } else {
      expect(decodeURIComponent(dataRequest()?.url.pathname ?? '')).toMatch(/\.GR30$/);
    }
  });

  it('uses the trimmed dataset code and sends trimmed codes without inventing alias notices', async () => {
    const result = await runToolContract(tool, {
      dataset_code: ' nama_10_gdp ',
      filters: { ...mainFilters, geo: [' DE + FR '] },
      since_period: '1975',
      until_period: '1995',
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      datasetCode: 'nama_10_gdp',
      [echo]: { filters: { ...mainFilters, geo: ['DE', 'FR'] } },
    });
    expect(rendered(result)).toContain('nama_10_gdp');
    expect(rendered(result)).not.toContain('Applied Eurostat geo code');
    expect(dataRequest()?.code).toBe('nama_10_gdp');
  });

  it('never widens a comma-only filter into an extraction without that filter', async () => {
    const result = await runToolContract(tool, {
      dataset_code: 'nama_10_gdp',
      filters: { ...mainFilters, geo: [' , + , '] },
    });
    const reason = route === 'statistics' ? 'no_results' : 'invalid_dimension';
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason,
          recovery: { hint: expect.stringContaining('eurostat_get_dimension_values') },
        },
      },
    });
    expect(rendered(result)).toContain('eurostat_get_dimension_values');
    expect(rendered(result)).toContain(`reason ${reason}`);
  });

  it('keeps Comext GR, GB and leading zeros literal in any case when routing a padded DS code', async () => {
    for (const [reporter, partner] of [
      ['GR', 'GB'],
      ['gr', 'gb'],
    ] as const) {
      const filters = {
        freq: ['A'],
        reporter: [reporter],
        partner: [partner],
        product: ['01012100'],
        flow: ['2'],
        indicators: ['VALUE_IN_EUROS'],
      };
      const result = await runToolContract(tool, {
        dataset_code: '  DS-045409  ',
        filters,
        since_period: '2024',
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        datasetCode: 'DS-045409',
        [echo]: { filters },
      });
      expect(rendered(result)).toContain('01012100');
      expect(rendered(result)).not.toContain('Applied Eurostat');
      const upstream = dataRequest();
      expect(upstream?.host).toBe('comext');
      if (route === 'statistics') {
        expect(upstream?.url.searchParams.get('reporter')).toBe(reporter);
        expect(upstream?.url.searchParams.get('partner')).toBe(partner);
        expect(upstream?.url.searchParams.get('product')).toBe('01012100');
      } else {
        expect(decodeURIComponent(upstream?.url.pathname ?? '')).toContain(
          `.${reporter}.${partner}.01012100.`,
        );
      }
    }
  });
});

describe('blank optional inputs (#129)', () => {
  let canvas: ReturnType<typeof withRealCanvas>['canvas'];
  let teardown: () => Promise<void>;

  beforeAll(() => {
    ({ canvas, teardown } = withRealCanvas());
  });
  afterAll(async () => {
    await teardown();
  });

  beforeEach(() => {
    requests.length = 0;
    setCanvas(canvas);
    initEurostatBulkService({} as never, {} as never);
    initEurostatDataService({} as never, {} as never);
    vi.stubGlobal('fetch', async (input: unknown) => {
      const request = routeOf(input);
      requests.push(request);
      const { code, route, url } = request;
      const dataset = code.toLowerCase();
      if (route === 'dataflow') {
        return xml(
          fixture(
            dataset === 'prc_colc_rents'
              ? 'dimension-values/prc-colc-rents-dataflow.xml'
              : 'dimension-values/nama-10-gdp-dataflow.xml',
          ),
        );
      }
      if (route === 'contentconstraint') {
        return xml(
          fixture(
            dataset === 'prc_colc_rents'
              ? 'dimension-values/prc-colc-rents-constraint.xml'
              : 'dimension-values/nama-10-gdp-constraint.xml',
          ),
        );
      }
      if (route === 'datastructure') return xml(fixture('nama-10-gdp-datastructure.xml'));
      if (route === 'statistics') {
        if (url.searchParams.getAll('geo').includes('EL')) {
          return json(
            fixture(`${DE_FR}.json`).replaceAll('"DE"', '"EL"').replace('"Germany"', '"Greece"'),
          );
        }
        return json(fixture(`${DE_FR}.json`));
      }
      if (route === 'data') return tsv(fixture(`${DE_FR}.tsv`));
      throw new Error(`Unexpected upstream path: ${url.pathname}`);
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('keeps direct input.safeParse strict — rejects "" on all six optional inputs (proves schemas were not widened)', () => {
    const cases = [
      [
        'query.geo_level',
        eurostatQueryDataset.input,
        { dataset_code: 'nama_10_gdp', geo_level: '' },
      ],
      ['query.lang', eurostatQueryDataset.input, { dataset_code: 'nama_10_gdp', lang: '' }],
      [
        'query.canvas_id',
        eurostatQueryDataset.input,
        { dataset_code: 'nama_10_gdp', canvas_id: '' },
      ],
      [
        'dimvals.geo_level',
        eurostatGetDimensionValues.input,
        { dataset_code: 'nama_10_gdp', dimension: 'geo', geo_level: '' },
      ],
      [
        'dimvals.canvas_id',
        eurostatGetDimensionValues.input,
        { dataset_code: 'nama_10_gdp', dimension: 'geo', canvas_id: '' },
      ],
      [
        'download.canvas_id',
        eurostatDownloadDataset.input,
        { dataset_code: 'nama_10_gdp', canvas_id: '' },
      ],
    ] as const;

    for (const [label, schema, input] of cases) {
      expect(schema.safeParse(input).success, label).toBe(false);
    }
  });

  it('accepts "" as unset on eurostat_query_dataset geo_level, lang and canvas_id via runToolContract', async () => {
    const slice = {
      dataset_code: 'nama_10_gdp',
      filters: { freq: ['A'], unit: ['CP_MEUR'], na_item: ['B1GQ'], geo: ['DE'] },
      since_period: '1975',
      until_period: '1995',
    };

    const blankGeoLevel = await runToolContract(eurostatQueryDataset, {
      ...slice,
      geo_level: '',
    } as never);
    expect(blankGeoLevel.isError).not.toBe(true);
    const geoReq = requests.findLast((r) => r.route === 'statistics');
    expect(geoReq?.url.searchParams.has('geoLevel')).toBe(false);
    expect(
      (blankGeoLevel.structuredContent as { appliedFilters?: { geoLevel?: string } }).appliedFilters
        ?.geoLevel,
    ).toBeUndefined();

    const blankLang = await runToolContract(eurostatQueryDataset, {
      ...slice,
      lang: '',
    } as never);
    expect(blankLang.isError).not.toBe(true);
    expect(requests.findLast((r) => r.route === 'statistics')?.url.searchParams.get('lang')).toBe(
      'EN',
    );

    const blankCanvasStaged = await runToolContract(eurostatQueryDataset, {
      ...slice,
      stage: true,
      canvas_id: '',
    } as never);
    expect(blankCanvasStaged.isError).not.toBe(true);
    const stagedBody = blankCanvasStaged.structuredContent as {
      canvasId?: string;
      tableName?: string;
    };
    expect(stagedBody.canvasId).toEqual(expect.any(String));
    expect(stagedBody.tableName).toMatch(/^df_[0-9a-f]{8}$/);
    expect(rendered(blankCanvasStaged)).toContain(stagedBody.tableName);

    const blankCanvasUnstaged = await runToolContract(eurostatQueryDataset, {
      ...slice,
      stage: false,
      canvas_id: '',
    } as never);
    expect(blankCanvasUnstaged.isError).not.toBe(true);
    expect(blankCanvasUnstaged.structuredContent).not.toHaveProperty('canvasId');
    expect(blankCanvasUnstaged.structuredContent).not.toHaveProperty('tableName');
  });

  it('accepts "" as unset on eurostat_get_dimension_values geo_level (leveled and unleveled) and canvas_id', async () => {
    const leveled = await runToolContract(eurostatGetDimensionValues, {
      dataset_code: 'nama_10_gdp',
      dimension: 'geo',
      geo_level: '',
    } as never);
    expect(leveled.isError).not.toBe(true);
    expect(leveled.structuredContent).toMatchObject({ geoLevel: 'country' });
    expect(rendered(leveled)).toContain('**Geo level:** `country`');

    const unleveled = await runToolContract(eurostatGetDimensionValues, {
      dataset_code: 'prc_colc_rents',
      dimension: 'geo',
      geo_level: '',
      limit: 100,
    } as never);
    expect(unleveled.isError).not.toBe(true);
    const unleveledBody = eurostatGetDimensionValues.output.parse(unleveled.structuredContent);
    expect(unleveledBody.geoLevel).toBeUndefined();
    expect(unleveledBody.totalCount).toBe(44);
    expect(unleveledBody.values).toHaveLength(44);
    expect(rendered(unleveled)).not.toContain('**Geo level:**');

    const blankCanvas = await runToolContract(eurostatGetDimensionValues, {
      dataset_code: 'nama_10_gdp',
      dimension: 'geo',
      canvas_id: '',
    } as never);
    expect(blankCanvas.isError).not.toBe(true);
    expect(blankCanvas.structuredContent).not.toHaveProperty('canvasId');
    expect(blankCanvas.structuredContent).not.toHaveProperty('tableName');
  });

  it('accepts "" as unset on eurostat_download_dataset canvas_id and mints a fresh canvas', async () => {
    const result = await runToolContract(eurostatDownloadDataset, {
      dataset_code: 'nama_10_gdp',
      filters: { freq: ['A'], unit: ['CP_MEUR'], na_item: ['B1GQ'], geo: ['DE', 'FR'] },
      since_period: '1975',
      until_period: '1995',
      canvas_id: '',
    } as never);
    expect(result.isError).not.toBe(true);
    const body = result.structuredContent as { canvasId?: string; tableName?: string };
    expect(body.canvasId).toEqual(expect.any(String));
    expect(body.tableName).toMatch(/^df_[0-9a-f]{8}$/);
    expect(rendered(result)).toContain(body.tableName);
  });

  it('combines #127 lowercase geo alias with #129 blank lang and geo_level on eurostat_query_dataset', async () => {
    const result = await runToolContract(eurostatQueryDataset, {
      dataset_code: 'nama_10_gdp',
      filters: { freq: ['A'], unit: ['CP_MEUR'], na_item: ['B1GQ'], geo: ['gr', 'fr'] },
      since_period: '1975',
      until_period: '1995',
      lang: '',
      geo_level: '',
    } as never);
    expect(result.isError).not.toBe(true);
    const upstream = requests.findLast((r) => r.route === 'statistics');
    expect(upstream?.url.searchParams.getAll('geo')).toEqual(['EL', 'fr']);
    expect(upstream?.url.searchParams.get('lang')).toBe('EN');
    expect(upstream?.url.searchParams.has('geoLevel')).toBe(false);
    expect(result.structuredContent).toMatchObject({
      appliedFilters: {
        filters: { freq: ['A'], unit: ['CP_MEUR'], na_item: ['B1GQ'], geo: ['EL', 'fr'] },
      },
      notice: expect.stringContaining('Applied Eurostat geo code EL for gr.'),
    });
    expect(rendered(result)).toContain('Applied Eurostat geo code EL for gr.');
  });

  it('still rejects required canvas_id "", whitespace-only "   ", and non-blank invalid values as invalid_arguments', async () => {
    const invalidCalls: Array<
      [string, Parameters<typeof runToolContract>[0], Record<string, unknown>]
    > = [
      // Required canvas_id "" on all three dataframe tools
      ['dataframe_describe required canvas_id ""', eurostatDataframeDescribe, { canvas_id: '' }],
      [
        'dataframe_query required canvas_id ""',
        eurostatDataframeQuery,
        { canvas_id: '', sql: 'SELECT 1' },
      ],
      [
        'dataframe_drop required canvas_id ""',
        eurostatDataframeDrop,
        { canvas_id: '', table_name: 'df_abcd1234' },
      ],
      // Whitespace-only "   " on all six optional inputs
      [
        'query geo_level "   "',
        eurostatQueryDataset,
        { dataset_code: 'nama_10_gdp', geo_level: '   ' },
      ],
      ['query lang "   "', eurostatQueryDataset, { dataset_code: 'nama_10_gdp', lang: '   ' }],
      [
        'query canvas_id "   "',
        eurostatQueryDataset,
        { dataset_code: 'nama_10_gdp', canvas_id: '   ' },
      ],
      [
        'dimvals geo_level "   "',
        eurostatGetDimensionValues,
        { dataset_code: 'nama_10_gdp', dimension: 'geo', geo_level: '   ' },
      ],
      [
        'dimvals canvas_id "   "',
        eurostatGetDimensionValues,
        { dataset_code: 'nama_10_gdp', dimension: 'geo', canvas_id: '   ' },
      ],
      [
        'download canvas_id "   "',
        eurostatDownloadDataset,
        { dataset_code: 'nama_10_gdp', canvas_id: '   ' },
      ],
      // Non-blank invalid values
      [
        'query geo_level "bogus"',
        eurostatQueryDataset,
        { dataset_code: 'nama_10_gdp', geo_level: 'bogus' },
      ],
      ['query lang "ES"', eurostatQueryDataset, { dataset_code: 'nama_10_gdp', lang: 'ES' }],
      [
        'query canvas_id "bad"',
        eurostatQueryDataset,
        { dataset_code: 'nama_10_gdp', canvas_id: 'bad' },
      ],
      [
        'dimvals geo_level "bogus"',
        eurostatGetDimensionValues,
        { dataset_code: 'nama_10_gdp', dimension: 'geo', geo_level: 'bogus' },
      ],
      [
        'dimvals canvas_id "bad"',
        eurostatGetDimensionValues,
        { dataset_code: 'nama_10_gdp', dimension: 'geo', canvas_id: 'bad' },
      ],
      [
        'download canvas_id "bad"',
        eurostatDownloadDataset,
        { dataset_code: 'nama_10_gdp', canvas_id: 'bad' },
      ],
    ];

    for (const [label, tool, args] of invalidCalls) {
      const result = await runToolContract(tool, args as never);
      expect(result.isError, label).toBe(true);
      expect(result.structuredContent, label).toMatchObject({
        error: { data: { reason: 'invalid_arguments' } },
      });
      expect(rendered(result), label).toContain('reason invalid_arguments');
    }
    expect(requests).toHaveLength(0);
  });
});
