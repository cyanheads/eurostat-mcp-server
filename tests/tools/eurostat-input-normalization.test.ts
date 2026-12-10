/**
 * @fileoverview Data-tool input normalization through the contract runner and real services.
 * @module tests/tools/eurostat-input-normalization.test
 */

import { readFileSync } from 'node:fs';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurostatDownloadDataset } from '@/mcp-server/tools/definitions/eurostat-download-dataset.tool.js';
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
    const { route, host, url } = request;
    if (route === 'datastructure') {
      return xml(
        host === 'comext'
          ? comextFixture('ds-045409-datastructure.xml')
          : fixture('nama-10-gdp-datastructure.xml'),
      );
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
      if (url.searchParams.getAll('GEO').includes('EL')) {
        return json(
          fixture(`${DE_FR}.json`)
            .replaceAll('"DE"', '"EL"')
            .replaceAll('"FR"', '"UK"')
            .replace('"Germany"', '"Greece"')
            .replace('"France"', '"United Kingdom"'),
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
      if (path.endsWith('.EL+UK')) {
        return tsv(fixture(`${DE_FR}.tsv`).replace(',DE\t', ',EL\t').replace(',FR\t', ',UK\t'));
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

describe.each(dataTools)('$tool.name input normalization', ({ tool, echo, route }) => {
  const rendered = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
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

  it('keeps Comext GR, GB and leading zeros literal when routing a padded DS code', async () => {
    const filters = {
      freq: ['A'],
      reporter: ['GR'],
      partner: ['GB'],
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
    expect(rendered(result)).not.toContain('Applied Eurostat geo code');
    const upstream = dataRequest();
    expect(upstream?.host).toBe('comext');
    if (route === 'statistics') {
      expect(upstream?.url.searchParams.get('reporter')).toBe('GR');
      expect(upstream?.url.searchParams.get('partner')).toBe('GB');
      expect(upstream?.url.searchParams.get('product')).toBe('01012100');
    } else {
      expect(decodeURIComponent(upstream?.url.pathname ?? '')).toMatch(/\.GR\.GB\.01012100\./);
    }
  });
});
