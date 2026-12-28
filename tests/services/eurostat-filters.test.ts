/**
 * @fileoverview Tests for the filter normalization both data tools share, and the check
 * that names the filter keys a dataset has no dimension for.
 * @module tests/services/eurostat-filters.test
 */

import { describe, expect, it } from 'vitest';
import {
  normalizeDatasetFilters,
  normalizeFilters,
  resolveCodePrefixAlias,
  unknownDimensionsMessage,
  unknownFilterKeys,
} from '@/services/eurostat-filters.js';

const ALL_28_GEO_DIMENSIONS = [
  'geo',
  'partner',
  'citizen',
  'c_birth',
  'c_resid',
  'resid',
  'c_dest',
  'c_orig',
  'c_load',
  'c_unload',
  'c_exp',
  'c_imp',
  'c_ctrl',
  'c_regis',
  'c_cabot',
  'c_trans',
  'par_mar',
  'rep_mar',
  'natvessr',
  'cities',
  'metroreg',
  'rbd',
  'rep_airp',
  'airp_pr',
  'net_seg',
  'net_seg10',
  'net_seg15',
  'net_seg20',
] as const;

describe('normalizeFilters', () => {
  it('drops blank values and the dimensions they leave empty', () => {
    expect(normalizeFilters({ geo: ['', 'DE', '  '], unit: [], na_item: ['\t'] })).toEqual({
      geo: ['DE'],
    });
  });

  it('preserves dots, letter case and leading zeros in literal codes', () => {
    expect(normalizeFilters({ code: ['.', '00.02', '0012', 'aB'] })).toEqual({
      code: ['.', '00.02', '0012', 'aB'],
    });
  });

  it('splits a value holding "+" into one value per code', () => {
    expect(normalizeFilters({ geo: ['DE+FR'] })).toEqual({ geo: ['DE', 'FR'] });
    expect(normalizeFilters({ geo: ['AT', 'DE+FR+IT'] })).toEqual({
      geo: ['AT', 'DE', 'FR', 'IT'],
    });
  });

  it('drops the blank pieces of a "+" value', () => {
    expect(normalizeFilters({ geo: ['DE+'] })).toEqual({ geo: ['DE'] });
    expect(normalizeFilters({ geo: ['+DE++ +FR'] })).toEqual({ geo: ['DE', 'FR'] });
    expect(normalizeFilters({ geo: ['+'], unit: ['CP_MEUR'] })).toEqual({ unit: ['CP_MEUR'] });
  });

  it('trims the dataset codes in comma and plus lists and padded single values', () => {
    expect(normalizeFilters({ geo: [' DE, FR +IT ', ' ES', ',PT,,NL,'] })).toEqual({
      geo: ['DE', 'FR', 'IT', 'ES', 'PT', 'NL'],
    });
  });

  it('retains a comma-only restriction across repeated normalization', () => {
    const filters = normalizeFilters({ geo: [' , + , '], unit: ['CP_MEUR'] });
    expect(filters.geo).toEqual([expect.stringContaining(',')]);
    expect(normalizeFilters(filters)).toEqual(filters);
  });
});

describe('normalizeDatasetFilters', () => {
  it('keeps canonical EL/UK, non-allowlisted dimensions, and prefixed filter values literal on the main host', () => {
    const filters = {
      geo: ['EL', 'UK', 'el', 'uk', 'GR30', 'GB1'],
      citizen: ['GR_X'],
      product: ['GR', 'GB'],
      rawmat: ['GR'],
      material: ['GR'],
      crudeoil: ['GR', 'GR_MSC'],
    };
    expect(normalizeDatasetFilters('une_rt_a', filters)).toEqual({ filters, notices: [] });
  });

  it('rewrites exact GR and GB in any case across all 28 main-host geographic dimensions with dimension-accurate notices', () => {
    for (const dim of ALL_28_GEO_DIMENSIONS) {
      const upper = normalizeDatasetFilters('migr_pop1ctz', { [dim]: ['GR', 'GB', 'DE'] });
      expect(upper, dim).toEqual({
        filters: { [dim]: ['EL', 'UK', 'DE'] },
        notices: [
          `Applied Eurostat ${dim} code EL for GR.`,
          `Applied Eurostat ${dim} code UK for GB.`,
        ],
      });

      const mixed = normalizeDatasetFilters('migr_pop1ctz', {
        [dim.toUpperCase()]: ['gr,it', 'Gb+de', '01012100'],
      });
      expect(mixed, dim).toEqual({
        filters: { [dim.toUpperCase()]: ['EL', 'it', 'UK', 'de', '01012100'] },
        notices: [
          `Applied Eurostat ${dim} code EL for gr.`,
          `Applied Eurostat ${dim} code UK for Gb.`,
        ],
      });
    }

    for (const variant of ['gr', 'Gr', 'gR', 'GR']) {
      expect(normalizeDatasetFilters('tps00001', { geo: [variant] })).toEqual({
        filters: { geo: ['EL'] },
        notices: [`Applied Eurostat geo code EL for ${variant}.`],
      });
    }
    for (const variant of ['gb', 'Gb', 'gB', 'GB']) {
      expect(normalizeDatasetFilters('tps00001', { geo: [variant] })).toEqual({
        filters: { geo: ['UK'] },
        notices: [`Applied Eurostat geo code UK for ${variant}.`],
      });
    }
  });

  it('deduplicates notices by (dimension, canonical) for mixed-case duplicates without deduplicating the filter array', () => {
    expect(normalizeDatasetFilters('tps00001', { geo: ['gr', 'GR'] })).toEqual({
      filters: { geo: ['EL', 'EL'] },
      notices: ['Applied Eurostat geo code EL for gr.'],
    });
    expect(normalizeDatasetFilters('tps00001', { geo: ['gr'], GEO: ['GR'] })).toEqual({
      filters: { geo: ['EL'], GEO: ['EL'] },
      notices: ['Applied Eurostat geo code EL for gr.'],
    });
    expect(normalizeDatasetFilters('migr_pop1ctz', { geo: ['gr', 'GB'], citizen: ['GR'] })).toEqual(
      {
        filters: { geo: ['EL', 'UK'], citizen: ['EL'] },
        notices: [
          'Applied Eurostat geo code EL for gr.',
          'Applied Eurostat geo code UK for GB.',
          'Applied Eurostat citizen code EL for GR.',
        ],
      },
    );
  });

  it('applies no aliases on Comext for any dimension or DS prefix casing', () => {
    const filters = { GEO: ['GB', 'GR', 'gr'], reporter: ['GB', 'gr'], partner: ['GR', 'gb'] };
    for (const code of ['ds-045409', 'DS-045409', ' ds-045409 ']) {
      expect(normalizeDatasetFilters(code, filters), code).toEqual({ filters, notices: [] });
    }
  });
});

describe('resolveCodePrefixAlias', () => {
  it('rewrites leading GR and GB in any case across all 28 main-host geographic dimensions', () => {
    for (const dim of ALL_28_GEO_DIMENSIONS) {
      expect(resolveCodePrefixAlias('nama_10r_2gdp', dim, 'GR'), dim).toEqual({
        prefix: 'EL',
        notice: `Applied Eurostat ${dim} code prefix EL for GR.`,
      });
      expect(resolveCodePrefixAlias('nama_10r_2gdp', dim.toUpperCase(), ' gb '), dim).toEqual({
        prefix: 'UK',
        notice: `Applied Eurostat ${dim} code prefix UK for gb.`,
      });
    }

    expect(resolveCodePrefixAlias('nama_10r_2gdp', 'geo', 'gr3')).toEqual({
      prefix: 'EL3',
      notice: 'Applied Eurostat geo code prefix EL3 for gr3.',
    });
    expect(resolveCodePrefixAlias('avia_paoa', 'rep_airp', 'GR_')).toEqual({
      prefix: 'EL_',
      notice: 'Applied Eurostat rep_airp code prefix EL_ for GR_.',
    });
    expect(resolveCodePrefixAlias('demo_r_pjangrp3', 'geo', 'gbc')).toEqual({
      prefix: 'UKC',
      notice: 'Applied Eurostat geo code prefix UKC for gbc.',
    });
    expect(resolveCodePrefixAlias('rail_tf_ns20_el', 'net_seg20', 'grs10')).toEqual({
      prefix: 'ELS10',
      notice: 'Applied Eurostat net_seg20 code prefix ELS10 for grs10.',
    });
  });

  it('leaves canonical, non-alias, single-character, and dotted prefixes untouched with no notice', () => {
    for (const input of ['EL', 'UK', 'el3', 'DE', 'de', 'G', 'GR.3', 'gb.1', 'GR.']) {
      expect(resolveCodePrefixAlias('nama_10r_2gdp', 'geo', input), input).toEqual({
        prefix: input,
      });
    }
    expect(resolveCodePrefixAlias('nama_10r_2gdp', 'geo', ' de ')).toEqual({ prefix: 'de' });
  });

  it('keeps non-allowlisted dimensions and Comext datasets literal with no notice', () => {
    for (const [dataset, dim] of [
      ['nrg_ti_coifpm', 'crudeoil'],
      ['gloe_crm_ps', 'product'],
      ['cei_gsr020', 'rawmat'],
      ['env_ac_mfa', 'material'],
      ['nama_10_gdp', 'unit'],
      ['DS-045409', 'partner'],
      ['ds-045409', 'geo'],
      [' ds-045409 ', 'reporter'],
    ] as const) {
      expect(resolveCodePrefixAlias(dataset, dim, 'GR'), `${dataset}:${dim}`).toEqual({
        prefix: 'GR',
      });
      expect(resolveCodePrefixAlias(dataset, dim, 'gb'), `${dataset}:${dim}`).toEqual({
        prefix: 'gb',
      });
    }
  });
});

describe('unknownFilterKeys', () => {
  const order = ['freq', 'statinfo', 'unit', 'rskpovth', 'sex', 'age', 'geo'];

  it('names the keys no dimension matches, in the order given', () => {
    expect(unknownFilterKeys(order, ['geo', 'indic_il', 'incgrp'])).toEqual(['indic_il', 'incgrp']);
  });

  it('matches a key to its dimension in any case', () => {
    expect(unknownFilterKeys(order, ['GEO', 'Unit', 'INDIC_IL'])).toEqual(['INDIC_IL']);
  });

  it('names nothing when every key is a dimension, or no key is given', () => {
    expect(unknownFilterKeys(order, ['geo', 'sex'])).toEqual([]);
    expect(unknownFilterKeys(order, [])).toEqual([]);
  });
});

describe('unknownDimensionsMessage', () => {
  it('names one key and lists the dimensions in key order', () => {
    expect(unknownDimensionsMessage(['country'], ['unit', 'geo'])).toBe(
      'Filter names "country", which is not a dimension of this dataset. Filterable dimensions, in key order: unit, geo.',
    );
  });

  it('names every key', () => {
    expect(
      unknownDimensionsMessage(
        ['indic_il', 'incgrp'],
        ['freq', 'statinfo', 'unit', 'rskpovth', 'sex', 'age', 'geo'],
      ),
    ).toBe(
      'Filter names "indic_il", "incgrp", which are not dimensions of this dataset. Filterable dimensions, in key order: freq, statinfo, unit, rskpovth, sex, age, geo.',
    );
  });
});
