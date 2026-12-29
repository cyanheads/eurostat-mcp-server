/**
 * @fileoverview Unit and HTTP-boundary tests for EurostatCalendarService.
 * @module tests/services/eurostat-calendar-service.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createFetchMock, createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as serverConfig from '@/config/server-config.js';
import {
  addCalendarDays,
  EurostatCalendarService,
  getEurostatCalendarService,
  hasDatasetCodeToken,
  initEurostatCalendarService,
  parseCalendarPayload,
  todayInLuxembourg,
} from '@/services/eurostat-calendar/eurostat-calendar-service.js';

const mockConfig = {} as never;
const mockStorage = {} as never;

const JAN_2027_RAW = readFileSync(
  new URL('../fixtures/calendar-2027-01.json', import.meta.url),
  'utf8',
);
const EDGE_CASES_RAW = readFileSync(
  new URL('../fixtures/calendar-edge-cases.json', import.meta.url),
  'utf8',
);

function jsonResponse(body: string, init: ResponseInit = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
}

describe('calendar date helpers', () => {
  it('resolves today in Europe/Luxembourg across UTC midnight boundaries (CET and CEST)', () => {
    // 23:30 UTC in December is 00:30 next day in CET (UTC+1)
    expect(todayInLuxembourg(new Date('2026-12-28T23:30:00Z'))).toBe('2026-12-29');
    // 22:30 UTC in July is 00:30 next day in CEST (UTC+2)
    expect(todayInLuxembourg(new Date('2026-07-01T22:30:00Z'))).toBe('2026-07-02');
    // Midday UTC matches same date in Luxembourg
    expect(todayInLuxembourg(new Date('2026-12-28T10:00:00Z'))).toBe('2026-12-28');
  });

  it('adds calendar days using UTC arithmetic across DST and leap years', () => {
    expect(addCalendarDays('2026-12-28', 90)).toBe('2027-03-28');
    expect(addCalendarDays('2028-01-01', 90)).toBe('2028-03-31');
    // Spans EU spring-forward DST transition
    expect(addCalendarDays('2027-03-01', 90)).toBe('2027-05-30');
    // Spans EU fall-back DST transition
    expect(addCalendarDays('2027-10-01', 90)).toBe('2027-12-30');
    expect(() => addCalendarDays('2026-02-29', 90)).toThrow(/Invalid ISO date/);
  });
});

describe('parseCalendarPayload', () => {
  it('strips post-window overflow, preserves in-window entries, and sorts deterministically', () => {
    const entries = parseCalendarPayload(JAN_2027_RAW, '2027-01-01', '2027-02-01');
    // 113 raw entries = 93 in-window (51 data releases + 42 articles) + 20 overflow (02-02..02-08)
    expect(entries).toHaveLength(93);
    expect(entries.filter((e) => e.isDataRelease)).toHaveLength(51);
    expect(
      entries.every((e) => e.release.date >= '2027-01-01' && e.release.date <= '2027-02-01'),
    ).toBe(true);

    const flash = entries.find(
      (e) =>
        e.release.date === '2027-01-06' && e.release.title === 'Flash estimate inflation euro area',
    );
    expect(flash?.release).toMatchObject({
      date: '2027-01-06',
      title: 'Flash estimate inflation euro area',
      referencePeriod: 'December 2026',
      theme: 'Economy and finance',
      types: ['Data release', 'Euro indicators release', 'Statistics Explained'],
      euroIndicator: true,
    });

    const unemp = entries.find(
      (e) => e.release.date === '2027-01-07' && e.release.title === 'Unemployment',
    );
    expect(unemp?.release).toMatchObject({
      date: '2027-01-07',
      referencePeriod: 'November 2026',
      datasetCodes: ['une_rt_m'],
      euroIndicator: true,
    });

    const hicp = entries.find(
      (e) => e.release.date === '2027-01-19' && e.release.title === 'Inflation (HICP)',
    );
    expect(hicp?.release).toMatchObject({
      date: '2027-01-19',
      referencePeriod: 'December 2026',
      euroIndicator: true,
    });
    expect(hicp?.release.datasetCodes).toContain('prc_hicp_manr');
  });

  it('normalizes sparse fields, drops literal "undefined" codes, and tie-breaks duplicate titles', () => {
    const entries = parseCalendarPayload(EDGE_CASES_RAW, '2025-01-01', '2027-12-31');
    expect(entries).toHaveLength(13);

    // Blank theme omitted (20257879)
    const esi = entries.find((e) => e.recordId === '20257879');
    expect(esi?.release).not.toHaveProperty('theme');
    expect(esi?.release.datasetCodes).toEqual(['teibs010']);
    expect(esi?.release.euroIndicator).toBe(true);

    // Blank period omitted on data release (20886594)
    const manure = entries.find((e) => e.recordId === '20886594');
    expect(manure?.release).not.toHaveProperty('referencePeriod');
    expect(manure?.release.theme).toBe('Agriculture, forestry and fisheries');

    // Literal "undefined" in datasetCodes dropped and key omitted (18158872)
    const ses = entries.find((e) => e.recordId === '18158872');
    expect(ses?.release).not.toHaveProperty('datasetCodes');

    // Duplicate (date, title) with different periods ordered by referencePeriod ('2024' < 'Q1/2025')
    const shortStay = entries.filter((e) => e.release.date === '2025-07-02');
    expect(shortStay.map((e) => [e.recordId, e.release.referencePeriod])).toEqual([
      ['20575263', '2024'],
      ['20575252', 'Q1/2025'],
    ]);

    // Duplicate (date, title, period) ordered by recordId ('20576759' < '21332325' even though fixture had 21332325 first)
    const farm = entries.filter((e) => e.release.date === '2025-10-31');
    expect(farm.map((e) => e.recordId)).toEqual(['20576759', '21332325']);

    // Tab/quotes, brackets, and NBSP preserved verbatim in title
    expect(entries.find((e) => e.recordId === '24663793')?.release.title).toBe(
      '"Municipal waste\t"',
    );
    expect(entries.find((e) => e.recordId === '24013873')?.release.title).toContain(
      '[Q1 2010 \u2013 Q4 2025]',
    );
    expect(entries.find((e) => e.recordId === '24469502')?.release.title).toContain(
      'households\u00a0and',
    );
  });

  it('sorts out-of-order types, deduplicates datasetCodes case-insensitively, and skips malformed entries', () => {
    const payload = JSON.stringify([
      {
        recordid: '1',
        start: '2027-01-10T11:00Z',
        title: 'Custom entry',
        period: '  Q1 2027  ',
        theme: '  ',
        euroind: false,
        datasetCodes: ' UNDEFINED, une_rt_m , UNE_RT_M, , prc_hicp_manr ',
        types: [
          { label: 'Statistics Explained', order: 4 },
          { label: 'Data release', order: 1 },
          { label: 'Data release', order: 1 },
        ],
      },
      // Malformed entries skipped when valid entries exist
      null,
      { recordid: '2', start: '2026-02-29T11:00Z', title: 'Impossible date' },
      { recordid: '3', start: '2027-01-10T11:00Z', title: '   ' },
    ]);

    const entries = parseCalendarPayload(payload, '2027-01-01', '2027-01-31');
    expect(entries).toHaveLength(1);
    expect(entries[0]?.release).toEqual({
      date: '2027-01-10',
      title: 'Custom entry',
      referencePeriod: 'Q1 2027',
      types: ['Data release', 'Statistics Explained'],
      euroIndicator: false,
      datasetCodes: ['une_rt_m', 'prc_hicp_manr'],
    });
  });

  it('rejects non-JSON, non-array, and wholly malformed non-empty payloads as non-retryable upstream_fault', () => {
    for (const bad of [
      '<html><body>Maintenance</body></html>',
      '{"error":"bad"}',
      '[{"unexpected":true}]',
    ]) {
      expect(() => parseCalendarPayload(bad, '2027-01-01', '2027-02-01')).toThrow(
        expect.objectContaining({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: expect.objectContaining({ reason: 'upstream_fault', retryable: false }),
        }),
      );
    }

    // Valid empty array is NOT an error
    expect(parseCalendarPayload('[]', '2030-01-01', '2030-04-01')).toEqual([]);
  });
});

describe('EurostatCalendarService', () => {
  let svc: EurostatCalendarService;

  beforeEach(() => {
    svc = new EurostatCalendarService(mockConfig, mockStorage);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('derives endpoint URL from EUROSTAT_BASE_URL origin and filters strictly to the window', async () => {
    const http = createFetchMock([
      {
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: jsonResponse(JAN_2027_RAW),
      },
    ]);
    http.install();
    try {
      const ctx = createMockContext();
      const result = await svc.listReleases(
        { fromDate: '2027-01-01', toDate: '2027-02-01', includeArticles: false, limit: 100 },
        ctx,
      );
      expect(http.calls).toHaveLength(1);
      const url = new URL(http.calls[0]!.request.url);
      expect(url.pathname).toBe('/eurostat/o/calendars/eventsJson');
      expect(url.searchParams.get('theme')).toBe('0');
      expect(url.searchParams.get('category')).toBe('0');
      expect(url.searchParams.get('start')).toBe('2027-01-01T00:00:00Z');
      expect(url.searchParams.get('end')).toBe('2027-02-01T23:59:59Z');

      expect(result.totalMatches).toBe(51);
      expect(result.hiddenArticleMatches).toBe(42);
      expect(result.releases).toHaveLength(51);
      expect(result.nextCursor).toBeUndefined();

      // Second call with includeArticles: true reuses the cached window (no 2nd fetch!)
      const withArticles = await svc.listReleases(
        { fromDate: '2027-01-01', toDate: '2027-02-01', includeArticles: true, limit: 100 },
        ctx,
      );
      expect(http.calls).toHaveLength(1);
      expect(withArticles.totalMatches).toBe(93);
      expect(withArticles.hiddenArticleMatches).toBe(0);
      expect(withArticles.releases).toHaveLength(93);
    } finally {
      http.restore();
    }
  });

  it('uses Europe/Luxembourg clock for defaults and rejects past to_date before any request', async () => {
    vi.useFakeTimers();
    // 2026-12-28T23:30:00Z is 2026-12-29 00:30 CET in Europe/Luxembourg
    vi.setSystemTime(new Date('2026-12-28T23:30:00Z'));

    const http = createFetchMock([
      {
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: jsonResponse('[]'),
      },
    ]);
    http.install();
    try {
      const ctx = createMockContext();

      // Past in Luxembourg (2026-12-28 < 2026-12-29) even though it equals UTC date
      await expect(
        svc.listReleases({ toDate: '2026-12-28', includeArticles: false, limit: 20 }, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'invalid_date_range',
          fromDate: '2026-12-29',
          toDate: '2026-12-28',
        },
      });
      expect(http.calls).toHaveLength(0);

      // Explicit inverted range fails before any request
      await expect(
        svc.listReleases(
          { fromDate: '2027-02-02', toDate: '2027-02-01', includeArticles: false, limit: 20 },
          ctx,
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_date_range' },
      });
      expect(http.calls).toHaveLength(0);

      // Omitted fromDate/toDate defaults to 2026-12-29..2027-03-29 (90 days in Luxembourg)
      const res = await svc.listReleases({ includeArticles: false, limit: 20 }, ctx);
      expect(res.fromDate).toBe('2026-12-29');
      expect(res.toDate).toBe('2027-03-29');
      expect(http.calls).toHaveLength(1);
    } finally {
      http.restore();
    }
  });

  it('matches folded queries across NBSP, tabs, brackets, punctuation, and hidden articles', async () => {
    const http = createFetchMock([
      {
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: jsonResponse(EDGE_CASES_RAW),
      },
    ]);
    http.install();
    try {
      const ctx = createMockContext();
      const base = { fromDate: '2025-01-01', toDate: '2027-12-31', limit: 20 };

      // NBSP folded to space
      const nbsp = await svc.listReleases(
        { ...base, query: 'households and businesses', includeArticles: false },
        ctx,
      );
      expect(nbsp.releases.map((r) => r.date)).toEqual(['2027-04-07']);

      // Tab + quotes in title
      const tab = await svc.listReleases(
        { ...base, query: 'municipal waste', includeArticles: false },
        ctx,
      );
      expect(tab.releases.map((r) => r.date)).toEqual(['2027-03-30']);

      // Spacing beside punctuation ("Rev. 2" finds "Rev.2")
      const rev2Spaced = await svc.listReleases(
        { ...base, query: 'NACE Rev. 2', includeArticles: false },
        ctx,
      );
      const rev2Compact = await svc.listReleases(
        { ...base, query: 'nace rev.2', includeArticles: false },
        ctx,
      );
      expect(rev2Spaced.releases.map((r) => r.date)).toEqual(['2025-04-30']);
      expect(rev2Compact.releases.map((r) => r.date)).toEqual(['2025-04-30']);

      // Hidden article count when includeArticles: false excludes a matching publication
      const hiddenBracket = await svc.listReleases(
        { ...base, query: 'mismatch unemployment', includeArticles: false },
        ctx,
      );
      expect(hiddenBracket.releases).toEqual([]);
      expect(hiddenBracket.totalMatches).toBe(0);
      expect(hiddenBracket.hiddenArticleMatches).toBe(1);

      const shownBracket = await svc.listReleases(
        { ...base, query: 'mismatch unemployment', includeArticles: true },
        ctx,
      );
      expect(shownBracket.releases).toHaveLength(1);
      expect(shownBracket.releases[0]?.title).toContain('[Q1 2010 \u2013 Q4 2025]');

      // Whitespace-only query counts as unset
      const blankQuery = await svc.listReleases(
        { ...base, query: '   ', includeArticles: false },
        ctx,
      );
      expect(blankQuery.query).toBeUndefined();
      expect(blankQuery.totalMatches).toBe(10);

      // Combining-mark-only query returns 0 matches rather than all entries
      const combiningOnly = await svc.listReleases(
        { ...base, query: '\u0301', includeArticles: true },
        ctx,
      );
      expect(combiningOnly.totalMatches).toBe(0);
      expect(combiningOnly.releases).toEqual([]);

      // All queries reused the single cached window
      expect(http.calls).toHaveLength(1);
    } finally {
      http.restore();
    }
  });

  it('walks all pages with bound cursors and rejects malformed or mismatched cursors before fetching', async () => {
    const http = createFetchMock([
      {
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: jsonResponse(JAN_2027_RAW),
      },
    ]);
    http.install();
    try {
      const ctx = createMockContext();
      const collected: Array<{ date: string; period: string | undefined; title: string }> = [];
      let cursor: string | undefined;
      let pages = 0;

      do {
        // Send a larger limit on page 2+ to confirm cursor pages ignore `limit`
        const res = await svc.listReleases(
          {
            fromDate: '2027-01-01',
            toDate: '2027-02-01',
            includeArticles: false,
            limit: cursor ? 50 : 10,
            cursor,
          },
          ctx,
        );
        pages += 1;
        for (const r of res.releases) {
          collected.push({ date: r.date, title: r.title, period: r.referencePeriod });
        }
        cursor = res.nextCursor;
        if (cursor) expect(res.releases).toHaveLength(10);
      } while (cursor);

      expect(pages).toBe(6);
      expect(collected).toHaveLength(51);
      expect(http.calls).toHaveLength(1);

      // Tampered, malformed, and cross-parameter cursors fail before any fetch
      const page1 = await svc.listReleases(
        { fromDate: '2027-01-01', toDate: '2027-02-01', includeArticles: false, limit: 5 },
        ctx,
      );
      expect(page1.nextCursor).toBeDefined();

      const badCases = [
        {
          fromDate: '2027-01-01',
          toDate: '2027-02-01',
          includeArticles: false,
          cursor: 'not-valid',
        },
        {
          fromDate: '2027-01-02',
          toDate: '2027-02-01',
          includeArticles: false,
          cursor: page1.nextCursor,
        },
        {
          fromDate: '2027-01-01',
          toDate: '2027-01-31',
          includeArticles: false,
          cursor: page1.nextCursor,
        },
        {
          fromDate: '2027-01-01',
          toDate: '2027-02-01',
          includeArticles: true,
          cursor: page1.nextCursor,
        },
        {
          fromDate: '2027-01-01',
          toDate: '2027-02-01',
          includeArticles: false,
          query: 'inflation',
          cursor: page1.nextCursor,
        },
      ];
      for (const bad of badCases) {
        await expect(svc.listReleases({ ...bad, limit: 5 }, ctx)).rejects.toMatchObject({
          code: JsonRpcErrorCode.InvalidParams,
          data: { reason: 'invalid_cursor' },
        });
      }
      // Still only 1 upstream fetch (none of the invalid cursors fetched!)
      expect(http.calls).toHaveLength(1);

      // Valid bound cursor with offset past the end returns an empty slice cleanly
      const pastEndCursor = encodeCursor({
        offset: 500,
        limit: 10,
        fromDate: '2027-01-01',
        toDate: '2027-02-01',
        includeArticles: false,
        query: '',
      });
      const pastEnd = await svc.listReleases(
        {
          fromDate: '2027-01-01',
          toDate: '2027-02-01',
          includeArticles: false,
          limit: 10,
          cursor: pastEndCursor,
        },
        ctx,
      );
      expect(pastEnd.releases).toEqual([]);
      expect(pastEnd.totalMatches).toBe(51);
      expect(pastEnd.nextCursor).toBeUndefined();
    } finally {
      http.restore();
    }
  });

  it('expires cached windows after 1 hour, deduplicates in-flight loads, and isolates caller cancellation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T12:00:00Z'));

    let resolveFirst!: (res: Response) => void;
    let callCount = 0;
    const http = createFetchMock([
      {
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: () => {
          callCount += 1;
          if (callCount === 1) {
            return new Promise<Response>((resolve) => {
              resolveFirst = resolve;
            });
          }
          return jsonResponse(JAN_2027_RAW);
        },
      },
    ]);
    http.install();
    try {
      // Pre-aborted caller never triggers an upstream request
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        svc.listReleases(
          { fromDate: '2027-01-01', toDate: '2027-02-01', includeArticles: false, limit: 10 },
          createMockContext({ signal: preAborted.signal }),
        ),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect(http.calls).toHaveLength(0);

      // Two concurrent callers share 1 upstream request; Caller A cancels without failing Caller B
      const abortA = new AbortController();
      const callerA = svc.listReleases(
        { fromDate: '2027-01-01', toDate: '2027-02-01', includeArticles: false, limit: 10 },
        createMockContext({ signal: abortA.signal }),
      );
      const callerB = svc.listReleases(
        { fromDate: '2027-01-01', toDate: '2027-02-01', includeArticles: false, limit: 10 },
        createMockContext(),
      );
      expect(http.calls).toHaveLength(1);

      abortA.abort();
      await expect(callerA).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });

      resolveFirst(jsonResponse(JAN_2027_RAW));
      const resB = await callerB;
      expect(resB.totalMatches).toBe(51);
      expect(http.calls).toHaveLength(1);

      // Within 1 hour TTL → cached
      vi.advanceTimersByTime(59 * 60 * 1000);
      await svc.listReleases(
        { fromDate: '2027-01-01', toDate: '2027-02-01', includeArticles: false, limit: 10 },
        createMockContext(),
      );
      expect(http.calls).toHaveLength(1);

      // Past 1 hour TTL → reloads
      vi.advanceTimersByTime(2 * 60 * 1000);
      await svc.listReleases(
        { fromDate: '2027-01-01', toDate: '2027-02-01', includeArticles: false, limit: 10 },
        createMockContext(),
      );
      expect(http.calls).toHaveLength(2);
    } finally {
      http.restore();
    }
  });

  it('never caches failed loads and maps HTTP 429 (delta & date), 5xx, 400, HTML 200, and network errors', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T19:00:00Z'));

    const http = createFetchMock();
    http.install();
    try {
      const ctx = createMockContext();

      // 1. HTTP 429 with delta-seconds Retry-After > maxDelayMs fails fast (1 attempt)
      http.route({
        once: true,
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: new Response('Quota Exhausted', {
          status: 429,
          headers: { 'Retry-After': '45' },
        }),
      });
      await expect(
        svc.listReleases(
          { fromDate: '2027-01-01', toDate: '2027-01-10', includeArticles: false, limit: 10 },
          ctx,
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'upstream_fault',
          status: 429,
          retryable: true,
          retryAfter: 45,
          recovery: { hint: expect.stringContaining('45 seconds') },
        },
      });
      expect(http.calls).toHaveLength(1);

      // 2. Failed load was NOT cached: next call for same window hits upstream and succeeds
      http.route({
        once: true,
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: jsonResponse('[]'),
      });
      const recovered = await svc.listReleases(
        { fromDate: '2027-01-01', toDate: '2027-01-10', includeArticles: false, limit: 10 },
        ctx,
      );
      expect(recovered.releases).toEqual([]);
      expect(http.calls).toHaveLength(2);

      // 3. HTTP 429 with HTTP-date Retry-After (2 minutes ahead)
      http.route({
        once: true,
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: new Response('Quota Exhausted', {
          status: 429,
          headers: { 'Retry-After': 'Mon, 28 Dec 2026 19:02:00 GMT' },
        }),
      });
      await expect(
        svc.listReleases(
          { fromDate: '2027-02-01', toDate: '2027-02-10', includeArticles: false, limit: 10 },
          ctx,
        ),
      ).rejects.toMatchObject({
        data: {
          reason: 'upstream_fault',
          status: 429,
          retryable: true,
          retryAfter: 120,
          recovery: { hint: expect.stringContaining('120 seconds') },
        },
      });

      // 4. HTTP 429 without Retry-After (retries and advises waiting a few minutes)
      http.reset();
      http.route({
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: new Response('Quota Exhausted', { status: 429 }),
      });
      const p429NoHeader = svc
        .listReleases(
          { fromDate: '2027-03-01', toDate: '2027-03-10', includeArticles: false, limit: 10 },
          ctx,
        )
        .catch((e: unknown) => e);
      await vi.runAllTimersAsync();
      expect(await p429NoHeader).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'upstream_fault',
          status: 429,
          retryable: true,
          recovery: { hint: expect.stringContaining('a few minutes') },
        },
      });
      expect(((await p429NoHeader) as { data?: Record<string, unknown> }).data).not.toHaveProperty(
        'retryAfter',
      );
      expect(http.calls).toHaveLength(4);

      // 5. HTTP 503 with Retry-After > maxDelayMs
      http.reset();
      http.route({
        once: true,
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: new Response('Service Unavailable', {
          status: 503,
          headers: { 'Retry-After': '180' },
        }),
      });
      await expect(
        svc.listReleases(
          { fromDate: '2027-04-01', toDate: '2027-04-10', includeArticles: false, limit: 10 },
          ctx,
        ),
      ).rejects.toMatchObject({
        data: {
          reason: 'upstream_fault',
          status: 503,
          retryable: true,
          retryAfter: 180,
          recovery: { hint: expect.stringContaining('3 minutes') },
        },
      });

      // 6. HTTP 400 fails fast as non-retryable upstream_fault
      http.reset();
      http.route({
        once: true,
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: new Response('Bad Request', { status: 400 }),
      });
      await expect(
        svc.listReleases(
          { fromDate: '2027-05-01', toDate: '2027-05-10', includeArticles: false, limit: 10 },
          ctx,
        ),
      ).rejects.toMatchObject({
        data: { reason: 'upstream_fault', status: 400, retryable: false },
      });
      expect(http.calls).toHaveLength(1);

      // 7. HTTP 200 HTML page fails fast as non-retryable upstream_fault (never empty releases)
      http.reset();
      http.route({
        once: true,
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: new Response('<html>Maintenance</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      });
      await expect(
        svc.listReleases(
          { fromDate: '2027-06-01', toDate: '2027-06-10', includeArticles: false, limit: 10 },
          ctx,
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_fault', retryable: false },
      });
      expect(http.calls).toHaveLength(1);

      // 8. Network error retries and throws retryable upstream_fault
      http.reset();
      http.route({
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: () => Promise.reject(new TypeError('fetch failed')),
      });
      const pNet = svc
        .listReleases(
          { fromDate: '2027-07-01', toDate: '2027-07-10', includeArticles: false, limit: 10 },
          ctx,
        )
        .catch((e: unknown) => e);
      await vi.runAllTimersAsync();
      expect(await pNet).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'upstream_fault', retryable: true },
      });
      expect(http.calls).toHaveLength(4);
    } finally {
      http.restore();
    }
  });

  it('isolates cached windows by origin when EUROSTAT_BASE_URL changes', async () => {
    const baseCfg = serverConfig.getServerConfig();
    const spy = vi.spyOn(serverConfig, 'getServerConfig');
    const http = createFetchMock([
      {
        match: (req) => req.url.startsWith('https://origin-a.test/eurostat/o/calendars/eventsJson'),
        respond: jsonResponse(JAN_2027_RAW),
      },
      {
        match: (req) => req.url.startsWith('https://origin-b.test/eurostat/o/calendars/eventsJson'),
        respond: jsonResponse('[]'),
      },
    ]);
    http.install();
    try {
      const ctx = createMockContext();
      spy.mockReturnValue({
        ...baseCfg,
        baseUrl: 'https://origin-a.test/eurostat/api/dissemination',
      });
      const fromA = await svc.listReleases(
        { fromDate: '2027-01-01', toDate: '2027-02-01', includeArticles: false, limit: 10 },
        ctx,
      );
      expect(fromA.totalMatches).toBe(51);

      spy.mockReturnValue({
        ...baseCfg,
        baseUrl: 'https://origin-b.test/eurostat/api/dissemination',
      });
      const fromB = await svc.listReleases(
        { fromDate: '2027-01-01', toDate: '2027-02-01', includeArticles: false, limit: 10 },
        ctx,
      );
      expect(fromB.totalMatches).toBe(0);
      expect(http.calls).toHaveLength(2);
    } finally {
      http.restore();
    }
  });

  it('maps retry_deadline_exceeded to Timeout with retryable: true, clean message, and no caching', async () => {
    vi.useFakeTimers();
    const baseCfg = serverConfig.getServerConfig();
    const cfgSpy = vi.spyOn(serverConfig, 'getServerConfig').mockReturnValue({
      ...baseCfg,
      requestTimeoutMs: 500,
    });

    const http = createFetchMock();
    http.install();
    try {
      const ctx = createMockContext();

      // 1. Hanging upstream hits requestTimeoutMs on attempt 1
      http.route({
        once: true,
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: (req) =>
          new Promise<Response>((_resolve, reject) => {
            req.signal.addEventListener('abort', () => {
              reject(req.signal.reason ?? new DOMException('Aborted', 'AbortError'));
            });
          }),
      });
      const hangingPromise = svc
        .listReleases(
          { fromDate: '2027-08-01', toDate: '2027-08-31', includeArticles: false, limit: 10 },
          ctx,
        )
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1_000);
      const hangingErr = (await hangingPromise) as {
        code: number;
        data?: Record<string, unknown>;
        message: string;
      };
      expect(hangingErr).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: {
          reason: 'retry_deadline_exceeded',
          fromDate: '2027-08-01',
          toDate: '2027-08-31',
          deadlineMs: 500,
          elapsedMs: expect.any(Number),
          retryAttempts: 1,
          retryable: true,
          recovery: {
            hint: "Eurostat's release calendar did not respond within the request deadline. Retry in a few minutes, or try a narrower from_date/to_date window.",
          },
        },
      });
      expect(hangingErr.message).toContain("Eurostat's release calendar");
      expect(hangingErr.message).toContain('2027-08-01..2027-08-31');
      expect(hangingErr.message).toContain('500 ms');
      expect(hangingErr.message).toContain('1 attempt');
      expect(hangingErr.message).not.toContain('fetchReleaseCalendar');

      // Failed timeout load was NOT cached: next call hits upstream and succeeds
      http.route({
        once: true,
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: jsonResponse('[]'),
      });
      const recovered = await svc.listReleases(
        { fromDate: '2027-08-01', toDate: '2027-08-31', includeArticles: false, limit: 10 },
        ctx,
      );
      expect(recovered.releases).toEqual([]);
      expect(http.calls).toHaveLength(2);

      // 2. Transient HTTP 503 whose retry backoff (1s base) exceeds the 500ms deadline
      http.reset();
      http.route({
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: new Response('Service Unavailable', { status: 503 }),
      });
      const backoffPromise = svc
        .listReleases(
          { fromDate: '2027-09-01', toDate: '2027-09-30', includeArticles: false, limit: 10 },
          ctx,
        )
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1_000);
      const backoffErr = (await backoffPromise) as {
        code: number;
        data?: Record<string, unknown>;
        message: string;
      };
      expect(backoffErr).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: {
          reason: 'retry_deadline_exceeded',
          fromDate: '2027-09-01',
          toDate: '2027-09-30',
          deadlineMs: 500,
          retryAttempts: 1,
          retryable: true,
        },
      });
      expect(backoffErr.message).not.toContain('fetchReleaseCalendar');
    } finally {
      cfgSpy.mockRestore();
      http.restore();
    }
  });

  it('initializes and returns the singleton via initEurostatCalendarService/getEurostatCalendarService', () => {
    initEurostatCalendarService(mockConfig, mockStorage);
    expect(getEurostatCalendarService()).toBeInstanceOf(EurostatCalendarService);
  });

  it('folds quotes, dashes, and ł/ø in calendar queries with cursor parity (#135)', async () => {
    const payload = JSON.stringify([
      {
        recordid: '101',
        start: '2027-01-05T11:00Z',
        title: 'Euro area – Łódzkie’s Q1 report (part 1)',
        types: [{ label: 'Data release', order: 1 }],
      },
      {
        recordid: '102',
        start: '2027-01-06T11:00Z',
        title: 'Euro area - Łódzkie’s Q1 report (part 2)',
        types: [{ label: 'Data release', order: 1 }],
      },
    ]);
    const http = createFetchMock([
      {
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: jsonResponse(payload),
      },
    ]);
    http.install();
    try {
      const ctx = createMockContext();
      const base = {
        fromDate: '2027-01-01',
        toDate: '2027-01-31',
        includeArticles: false,
        limit: 1,
      };
      const p1Plain = await svc.listReleases({ ...base, query: "euro area - lodzkie's" }, ctx);
      const p1Typo = await svc.listReleases({ ...base, query: 'euro area – łódzkie’s' }, ctx);
      expect(p1Plain.query).toBe("euro area - lodzkie's");
      expect(p1Typo.query).toBe('euro area – łódzkie’s');
      expect({ ...p1Plain, query: undefined }).toEqual({ ...p1Typo, query: undefined });
      expect(p1Plain.totalMatches).toBe(2);
      expect(p1Plain.releases[0]?.title).toBe('Euro area – Łódzkie’s Q1 report (part 1)');

      // Cursor from plain spelling continues under typographic spelling.
      const p2 = await svc.listReleases(
        { ...base, query: 'euro area – łódzkie’s', cursor: p1Plain.nextCursor },
        ctx,
      );
      expect(p2.releases[0]?.title).toBe('Euro area - Łódzkie’s Q1 report (part 2)');
      expect(p2.nextCursor).toBeUndefined();
    } finally {
      http.restore();
    }
  });

  it('matches dataset codes by prefix for digit/underscore tokens while keeping title-only words and article filtering intact (#137)', async () => {
    // Combine JAN_2027_RAW with the real article-only entry carrying datasetCodes (recordId 18696964).
    const janEntries = JSON.parse(JAN_2027_RAW) as unknown[];
    const combined = JSON.stringify([
      ...janEntries,
      {
        recordid: '18696964',
        start: '2027-01-12T11:00Z',
        title: 'Services production (volume) index overview',
        period: '2024',
        theme: 'Industry, trade and services',
        euroind: false,
        datasetCodes: 'sts_sepr_m,sts_sepr_q,sts_sepr_a',
        types: [{ label: 'Statistics Explained', order: 4 }],
      },
    ]);
    const http = createFetchMock([
      {
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: jsonResponse(combined),
      },
    ]);
    http.install();
    try {
      const ctx = createMockContext();
      const base = {
        fromDate: '2027-01-01',
        toDate: '2027-02-01',
        includeArticles: false,
        limit: 50,
      };

      // Exact code (lower, upper) and ANDed title + code return identical releases.
      const lower = await svc.listReleases({ ...base, query: 'une_rt_m' }, ctx);
      const upper = await svc.listReleases({ ...base, query: 'UNE_RT_M' }, ctx);
      const combinedQuery = await svc.listReleases(
        { ...base, query: 'unemployment une_rt_m' },
        ctx,
      );
      expect(lower.totalMatches).toBe(2);
      expect(lower.releases.map((r) => r.date)).toEqual(['2027-01-07', '2027-02-01']);
      expect(upper.releases).toEqual(lower.releases);
      expect(combinedQuery.releases).toEqual(lower.releases);

      // Cursor from une_rt_m continues under UNE_RT_M.
      const p1 = await svc.listReleases({ ...base, query: 'une_rt_m', limit: 1 }, ctx);
      const p2 = await svc.listReleases(
        { ...base, query: 'UNE_RT_M', limit: 1, cursor: p1.nextCursor },
        ctx,
      );
      expect(p1.releases.map((r) => r.date)).toEqual(['2027-01-07']);
      expect(p2.releases.map((r) => r.date)).toEqual(['2027-02-01']);

      // Code prefix matches multiple HICP entries; digit-only code matches ESI.
      const hicp = await svc.listReleases({ ...base, query: 'prc_hicp' }, ctx);
      expect(hicp.releases.map((r) => [r.date, r.title])).toEqual([
        ['2027-01-06', 'Flash estimate inflation euro area'],
        ['2027-01-19', 'Inflation (HICP)'],
      ]);
      const esi = await svc.listReleases({ ...base, query: 'teibs010' }, ctx);
      expect(esi.totalMatches).toBe(2);
      expect(esi.releases.every((r) => r.datasetCodes?.includes('teibs010'))).toBe(true);
      // Short single-digit prefix still prefix-matches datasetCodes during search (/[0-9_]/ stays intact).
      const esiPrefix = await svc.listReleases({ ...base, query: 'teibs0' }, ctx);
      expect(esiPrefix.totalMatches).toBe(2);

      // Non-prefix code substring does not match; mismatched title+code ANDed returns 0.
      expect((await svc.listReleases({ ...base, query: 'rt_m' }, ctx)).totalMatches).toBe(0);
      expect(
        (await svc.listReleases({ ...base, query: 'unemployment prc_hicp' }, ctx)).totalMatches,
      ).toBe(0);
      expect((await svc.listReleases({ ...base, query: 'nama_10r_2gdp' }, ctx)).totalMatches).toBe(
        0,
      );

      // Words without digits or underscores never match datasetCodes (title-only).
      expect((await svc.listReleases({ ...base, query: 'teibs' }, ctx)).totalMatches).toBe(0);
      expect((await svc.listReleases({ ...base, query: 'prc' }, ctx)).totalMatches).toBe(0);

      // Article-only entry carrying datasetCodes increments hiddenArticleMatches when includeArticles: false.
      // JAN_2027_RAW has 1 in-window sts_sepr_m data release (plus 1 in post-window overflow); our appended article adds 1 hidden match.
      const seprData = await svc.listReleases({ ...base, query: 'sts_sepr_m' }, ctx);
      expect(seprData.totalMatches).toBe(1);
      expect(seprData.hiddenArticleMatches).toBe(1);
      const seprAll = await svc.listReleases(
        { ...base, query: 'sts_sepr_m', includeArticles: true },
        ctx,
      );
      expect(seprAll.totalMatches).toBe(2);
      expect(seprAll.hiddenArticleMatches).toBe(0);

      expect(http.calls).toHaveLength(1);
    } finally {
      http.restore();
    }
  });

  it('classifies real Eurostat dataset-code shapes vs natural title+number queries in hasDatasetCodeToken (VA-5 / #137)', () => {
    for (const codeLike of [
      'nama_10_gdp',
      'prc_hicp',
      'env_air_no2',
      'une_rt_m',
      'teibs010',
      'tps00001',
      'tgs00010',
      'tai02',
      'tipsbp100',
      'tqoe1c2',
      'tqoe3a5',
      'tqoe3b4',
      'tqoe4a3',
      'DS-045409',
      'DS-059358',
      'DS\u2013045409',
      'ds-05',
      'GDP nama_10_gdp',
      'inflation teibs010',
    ]) {
      expect(hasDatasetCodeToken(codeLike), `expected true for ${JSON.stringify(codeLike)}`).toBe(
        true,
      );
    }

    for (const naturalTitle of [
      'GDP 2028',
      'inflation Q4 2027',
      'Q1',
      'CO2 emissions',
      'NO2 levels',
      'PM2.5',
      'PM10',
      'EU27',
      'EA20',
      'G20',
      '100',
      'NUTS2',
      'NUTS3',
      'COVID-19',
      'Rev.2',
      'Q1/2027',
      'stats4beginners',
      'inflation',
      '___',
    ]) {
      expect(
        hasDatasetCodeToken(naturalTitle),
        `expected false for ${JSON.stringify(naturalTitle)}`,
      ).toBe(false);
    }
  });
});
