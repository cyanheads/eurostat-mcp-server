/**
 * @fileoverview Contract and dual-surface tests for eurostat_list_releases.
 * @module tests/tools/eurostat-list-releases.tool.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { validateDefinitions } from '@cyanheads/mcp-ts-core/linter';
import {
  createFetchMock,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as serverConfig from '@/config/server-config.js';
import {
  createEurostatListReleases,
  eurostatListReleases,
} from '@/mcp-server/tools/definitions/eurostat-list-releases.tool.js';
import { initEurostatCalendarService } from '@/services/eurostat-calendar/eurostat-calendar-service.js';

const JAN_2027_RAW = readFileSync(
  new URL('../fixtures/calendar-2027-01.json', import.meta.url),
  'utf8',
);
const EDGE_CASES_RAW = readFileSync(
  new URL('../fixtures/calendar-edge-cases.json', import.meta.url),
  'utf8',
);

const textOf = (content: ReadonlyArray<{ text?: string; type: string }>): string =>
  content.map((block) => ('text' in block && block.text ? block.text : '')).join('\n');

describe('eurostat_list_releases', () => {
  beforeEach(() => {
    initEurostatCalendarService({} as never, {} as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('passes MCP definition linter with zero errors and zero warnings', () => {
    const report = validateDefinitions({ tools: [eurostatListReleases] });
    expect(report.passed).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('rejects impossible dates and treats blank strings as unset through runToolContract', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T23:30:00Z')); // 2026-12-29 in Europe/Luxembourg

    const http = createFetchMock([
      {
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: new Response('[]', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      },
    ]);
    http.install();
    try {
      // Impossible calendar dates fail Zod z.iso.date() validation before any request
      for (const bad of [
        { from_date: '2026-02-29' },
        { to_date: '2026-02-30' },
        { from_date: '2027-1-7' },
      ]) {
        const failed = await runToolContract(eurostatListReleases, bad);
        expect(failed.isError).toBe(true);
        expect(failed.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            data: { reason: 'invalid_arguments' },
          },
        });
      }
      expect(http.calls).toHaveLength(0);

      // Inverted date range fails invalid_date_range before any request
      const inverted = await runToolContract(eurostatListReleases, {
        from_date: '2027-02-01',
        to_date: '2027-01-01',
      });
      expect(inverted.isError).toBe(true);
      expect(inverted.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_date_range', fromDate: '2027-02-01', toDate: '2027-01-01' },
        },
      });
      expect(textOf(inverted.content)).toContain('invalid_date_range');
      expect(http.calls).toHaveLength(0);

      // Omitted from_date with past to_date (Luxembourg today = 2026-12-29) fails invalid_date_range
      const pastTo = await runToolContract(eurostatListReleases, { to_date: '2026-12-28' });
      expect(pastTo.isError).toBe(true);
      expect(pastTo.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_date_range', fromDate: '2026-12-29', toDate: '2026-12-28' },
        },
      });
      expect(textOf(pastTo.content)).toContain('2026-12-29');
      expect(http.calls).toHaveLength(0);

      // Blank "" on from_date, to_date, query, cursor counts as unset via 0.13.29 blank_as_absent + handler trim
      const blanks = await runToolContract(eurostatListReleases, {
        from_date: '',
        to_date: '',
        query: '',
        cursor: '',
      });
      expect(blanks.isError).not.toBe(true);
      expect(blanks.structuredContent).toMatchObject({
        releases: [],
        fromDate: '2026-12-29',
        toDate: '2027-03-29',
        totalMatches: 0,
        truncated: false,
      });
      expect(blanks.structuredContent).not.toHaveProperty('query');
      expect(http.calls).toHaveLength(1);
    } finally {
      http.restore();
    }
  });

  it('renders both structuredContent and content[] with escaped upstream text and enrichment', async () => {
    const http = createFetchMock([
      {
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: new Response(EDGE_CASES_RAW, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      },
    ]);
    http.install();
    try {
      const result = await runToolContract(eurostatListReleases, {
        from_date: '2025-01-01',
        to_date: '2027-12-31',
        include_articles: true,
        limit: 50,
      });
      expect(result.isError).not.toBe(true);
      const sc = result.structuredContent as {
        fromDate: string;
        releases: Array<{
          datasetCodes?: string[];
          date: string;
          euroIndicator: boolean;
          referencePeriod?: string;
          theme?: string;
          title: string;
          types: string[];
        }>;
        toDate: string;
        totalMatches: number;
        truncated: boolean;
      };
      expect(sc.fromDate).toBe('2025-01-01');
      expect(sc.toDate).toBe('2027-12-31');
      expect(sc.totalMatches).toBe(13);
      expect(sc.truncated).toBe(false);

      // Structured content preserves exact text; markdown content[] escapes brackets cleanly
      const bracketed = sc.releases.find((r) => r.title.includes('[Q1 2010'));
      expect(bracketed?.title).toContain('[Q1 2010 \u2013 Q4 2025]');
      const md = textOf(result.content);
      expect(md).toContain('\\[Q1 2010 \u2013 Q4 2025\\]');
      expect(md).toContain('"Municipal waste\t"');
      expect(md).toContain('households\u00a0and businesses');
      expect(md).toContain('teibs010');
      expect(md).toContain('**Euro indicator:** true');
      expect(md).toContain('**Euro indicator:** false');
      expect(md).toContain('2025-01-01');
      expect(md).toContain('2027-12-31');
    } finally {
      http.restore();
    }
  });

  it('surfaces empty-window notices, hidden-article hints, and escaped query text on both surfaces', async () => {
    const http = createFetchMock([
      {
        match: (req) => req.url.includes('start=2030-01-01'),
        respond: new Response('[]', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      },
      {
        match: (req) => req.url.includes('start=2027-01-01'),
        respond: new Response(JAN_2027_RAW, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      },
    ]);
    http.install();
    try {
      // 1. Empty future window
      const empty = await runToolContract(eurostatListReleases, {
        from_date: '2030-01-01',
        to_date: '2030-04-01',
      });
      expect(empty.isError).not.toBe(true);
      expect(empty.structuredContent).toMatchObject({
        releases: [],
        fromDate: '2030-01-01',
        toDate: '2030-04-01',
        totalMatches: 0,
        truncated: false,
        notice: expect.stringContaining('2030-01-01 and 2030-04-01'),
      });
      expect(textOf(empty.content)).toContain('2030-01-01 and 2030-04-01');

      // 2. Query matching only a News article ("Fuel price inflation") with include_articles: false
      const hidden = await runToolContract(eurostatListReleases, {
        from_date: '2027-01-01',
        to_date: '2027-02-01',
        query: 'fuel',
      });
      expect(hidden.isError).not.toBe(true);
      expect(hidden.structuredContent).toMatchObject({
        releases: [],
        totalMatches: 0,
        truncated: false,
        query: 'fuel',
        notice: expect.stringMatching(/1 non-data-release entry.*include_articles: true/),
      });
      expect(textOf(hidden.content)).toContain('include_articles: true');

      // Re-run with include_articles: true hits cache and returns the article
      const shown = await runToolContract(eurostatListReleases, {
        from_date: '2027-01-01',
        to_date: '2027-02-01',
        query: 'fuel',
        include_articles: true,
      });
      expect(shown.isError).not.toBe(true);
      expect(shown.structuredContent).toMatchObject({
        releases: [expect.objectContaining({ date: '2027-01-22', title: 'Fuel price inflation' })],
        totalMatches: 1,
      });

      // 3. Zero matches with Markdown syntax in query stays raw in structuredContent.notice and escapes in content[]
      const escapedNotice = await runToolContract(eurostatListReleases, {
        from_date: '2027-01-01',
        to_date: '2027-02-01',
        query: 'no_match *wild* [x]',
      });
      expect(escapedNotice.isError).not.toBe(true);
      expect(escapedNotice.structuredContent).toMatchObject({
        releases: [],
        totalMatches: 0,
        notice: expect.stringContaining('no_match *wild* [x]'),
      });
      expect((escapedNotice.structuredContent as { notice: string }).notice).not.toContain(
        '\\*wild\\*',
      );
      expect(textOf(escapedNotice.content)).toContain('no_match \\*wild\\* \\[x\\]');

      const mdQuery = await runToolContract(eurostatListReleases, {
        from_date: '2027-01-01',
        to_date: '2027-02-01',
        query: '*foo_1* [bar]',
      });
      expect(mdQuery.isError).not.toBe(true);
      const mdNotice = (mdQuery.structuredContent as { notice: string }).notice;
      expect(mdNotice).toContain('"*foo_1* [bar]"');
      expect(mdNotice).not.toContain('\\*');
      expect(mdNotice).not.toContain('\\[');
      expect(textOf(mdQuery.content)).toContain('"\\*foo_1\\* \\[bar\\]"');
    } finally {
      http.restore();
    }
  });

  it('enforces limit clamping on page 1, skips clamping on cursor pages, and handles offset-past-end', async () => {
    const http = createFetchMock([
      {
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: new Response(JAN_2027_RAW, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      },
    ]);
    http.install();
    try {
      // Page 1 clamps oversized limit to 100 with notice
      const clamped = await runToolContract(eurostatListReleases, {
        from_date: '2027-01-01',
        to_date: '2027-02-01',
        limit: 500,
      });
      expect(clamped.isError).not.toBe(true);
      expect(clamped.structuredContent).toMatchObject({
        totalMatches: 51,
        truncated: false,
        notice: 'limit requested 500; applied 100, the supported maximum.',
      });
      expect(textOf(clamped.content)).toContain('limit requested 500; applied 100');

      // Rejecting policy (clampLimits: false) rejects limit > 100 at schema boundary
      const strictTool = createEurostatListReleases(false);
      const rejected = await runToolContract(strictTool, {
        from_date: '2027-01-01',
        to_date: '2027-02-01',
        limit: 101,
      });
      expect(rejected.isError).toBe(true);
      expect(rejected.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });

      // Cursor page ignores oversized limit without clamping or logging a clamp
      const page1 = await runToolContract(eurostatListReleases, {
        from_date: '2027-01-01',
        to_date: '2027-02-01',
        limit: 5,
      });
      const nextCursor = (page1.structuredContent as { nextCursor: string }).nextCursor;
      const ctx = createMockContext({ errors: eurostatListReleases.errors });
      const logSpy = vi.spyOn(ctx.log, 'info');
      const page2 = await eurostatListReleases.handler(
        eurostatListReleases.input.parse({
          from_date: '2027-01-01',
          to_date: '2027-02-01',
          limit: 500,
          cursor: nextCursor,
        }),
        ctx,
      );
      expect(page2.releases).toHaveLength(5);
      expect(logSpy.mock.calls.filter(([msg]) => msg === 'Read limit clamped')).toHaveLength(0);

      // Cursor past end surfaces offset-past-end notice rather than empty-window notice
      const pastCursor = encodeCursor({
        offset: 200,
        limit: 10,
        fromDate: '2027-01-01',
        toDate: '2027-02-01',
        includeArticles: false,
        query: '',
      });
      const pastEnd = await runToolContract(eurostatListReleases, {
        from_date: '2027-01-01',
        to_date: '2027-02-01',
        cursor: pastCursor,
      });
      expect(pastEnd.isError).not.toBe(true);
      expect(pastEnd.structuredContent).toMatchObject({
        releases: [],
        totalMatches: 51,
        truncated: false,
        notice: expect.stringContaining('Cursor offset is past the end'),
      });

      // Tampered and mismatched cursors fail invalid_cursor on both surfaces
      for (const badCursor of [
        { from_date: '2027-01-01', to_date: '2027-02-01', cursor: 'tampered!!!' },
        { from_date: '2027-01-01', to_date: '2027-02-01', query: 'inflation', cursor: nextCursor },
      ]) {
        const invalid = await runToolContract(eurostatListReleases, badCursor);
        expect(invalid.isError).toBe(true);
        expect(invalid.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            data: {
              reason: 'invalid_cursor',
              recovery: { hint: expect.stringContaining('Repeat the call without a cursor') },
            },
          },
        });
        expect(textOf(invalid.content)).toContain('reason invalid_cursor');
      }
    } finally {
      http.restore();
    }
  });

  it('surfaces HTTP 429 retryAfter and wait guidance on both error surfaces', async () => {
    const http = createFetchMock([
      {
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: new Response('Quota Exhausted', {
          status: 429,
          headers: { 'Retry-After': '45' },
        }),
      },
    ]);
    http.install();
    try {
      const failed = await runToolContract(eurostatListReleases, {
        from_date: '2027-01-01',
        to_date: '2027-02-01',
      });
      expect(failed.isError).toBe(true);
      expect(failed.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'upstream_fault',
            status: 429,
            retryable: true,
            retryAfter: 45,
            recovery: { hint: expect.stringContaining('45 seconds') },
          },
        },
      });
      const text = textOf(failed.content);
      expect(text).toContain('45 seconds');
      expect(text).toContain('retry after 45 s');
      expect(text).toContain('reason upstream_fault');
    } finally {
      http.restore();
    }
  });

  it('declares and surfaces retry_deadline_exceeded as a retryable Timeout on both surfaces', async () => {
    expect(
      eurostatListReleases.errors?.find(({ reason }) => reason === 'retry_deadline_exceeded'),
    ).toMatchObject({
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      retryable: true,
      thrownBy: 'service',
    });

    vi.useFakeTimers();
    const baseCfg = serverConfig.getServerConfig();
    const cfgSpy = vi.spyOn(serverConfig, 'getServerConfig').mockReturnValue({
      ...baseCfg,
      requestTimeoutMs: 500,
    });

    const http = createFetchMock([
      {
        match: (req) => req.url.includes('/eurostat/o/calendars/eventsJson'),
        respond: (req) =>
          new Promise<Response>((_resolve, reject) => {
            req.signal.addEventListener('abort', () => {
              reject(req.signal.reason ?? new DOMException('Aborted', 'AbortError'));
            });
          }),
      },
    ]);
    http.install();
    try {
      const pending = runToolContract(eurostatListReleases, {
        from_date: '2027-01-01',
        to_date: '2027-02-01',
      });
      await vi.advanceTimersByTimeAsync(1_000);
      const failed = await pending;
      expect(failed.isError).toBe(true);
      expect(failed.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.Timeout,
          message: expect.stringContaining("Eurostat's release calendar"),
          data: {
            reason: 'retry_deadline_exceeded',
            fromDate: '2027-01-01',
            toDate: '2027-02-01',
            deadlineMs: 500,
            retryAttempts: 1,
            retryable: true,
            recovery: {
              hint: "Eurostat's release calendar did not respond within the request deadline. Retry in a few minutes, or try a narrower from_date/to_date window.",
            },
          },
        },
      });
      const text = textOf(failed.content);
      expect(text).toContain("Eurostat's release calendar");
      expect(text).toContain('reason retry_deadline_exceeded');
      expect(text).toContain('narrower from_date/to_date window');
      expect(text).not.toContain('fetchReleaseCalendar');
      expect(
        (failed.structuredContent as { error: { message: string } }).error.message,
      ).not.toContain('fetchReleaseCalendar');
    } finally {
      cfgSpy.mockRestore();
      http.restore();
    }
  });

  it('matches dataset codes in query, keeps cursor parity, and tunes zero-match notices on both surfaces (#137)', async () => {
    const articleOnly = JSON.stringify([
      {
        recordid: '18696964',
        start: '2025-03-12T11:00Z',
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
        match: (req) => req.url.includes('start=2027-01-01'),
        respond: new Response(JAN_2027_RAW, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      },
      {
        match: (req) => req.url.includes('start=2025-03-01'),
        respond: new Response(articleOnly, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      },
    ]);
    http.install();
    try {
      // Code query + cursor parity across case
      const window = { from_date: '2027-01-01', to_date: '2027-02-01' };
      for (const [query, title] of [
        ['inflation – flash', 'Flash estimate inflation euro area'],
        ['“une_rt_m”,', 'Unemployment'],
      ] as const) {
        const result = await runToolContract(eurostatListReleases, { ...window, query });
        expect(result.structuredContent).toMatchObject({
          query,
          releases: expect.arrayContaining([expect.objectContaining({ title })]),
        });
        expect(textOf(result.content)).toContain(title);
      }
      const p1 = await runToolContract(eurostatListReleases, {
        from_date: '2027-01-01',
        to_date: '2027-02-01',
        query: 'une_rt_m',
        limit: 1,
      });
      expect(p1.isError).not.toBe(true);
      expect(p1.structuredContent).toMatchObject({
        totalMatches: 2,
        truncated: true,
        releases: [expect.objectContaining({ date: '2027-01-07', datasetCodes: ['une_rt_m'] })],
      });
      const p2 = await runToolContract(eurostatListReleases, {
        from_date: '2027-01-01',
        to_date: '2027-02-01',
        query: 'UNE_RT_M',
        cursor: (p1.structuredContent as { nextCursor: string }).nextCursor,
      });
      expect(p2.isError).not.toBe(true);
      expect(p2.structuredContent).toMatchObject({
        totalMatches: 2,
        truncated: false,
        releases: [expect.objectContaining({ date: '2027-02-01', datasetCodes: ['une_rt_m'] })],
      });

      // Zero-match code query appends no-dataset-code guidance on both surfaces
      const codeMiss = await runToolContract(eurostatListReleases, {
        from_date: '2027-01-01',
        to_date: '2027-02-01',
        query: 'nama_10r_2gdp',
      });
      const expectedSentence =
        'Most calendar entries name no dataset code, so the release may be listed by title alone.';
      expect(codeMiss.structuredContent).toMatchObject({
        releases: [],
        totalMatches: 0,
        notice: `No data releases matched "nama_10r_2gdp" between 2027-01-01 and 2027-02-01. Broaden the query or widen from_date/to_date. ${expectedSentence}`,
      });
      expect(textOf(codeMiss.content)).toContain('nama_10r_2gdp');
      expect(textOf(codeMiss.content)).toContain(expectedSentence);
      const quoted = await runToolContract(eurostatListReleases, {
        ...window,
        query: '"nama_10r_2gdp"?',
      });
      expect(quoted.structuredContent).toMatchObject({
        notice: expect.stringContaining(expectedSentence),
      });
      expect(textOf(quoted.content)).toContain(expectedSentence);

      // Zero-match title-only query (no dataset-code shape) omits the no-dataset-code sentence
      for (const titleQuery of [
        'nonexistent',
        'GDP 2028',
        'inflation Q4 2027',
        'CO2 emissions',
        'EU27',
        '100',
      ]) {
        const titleMiss = await runToolContract(eurostatListReleases, {
          from_date: '2027-01-01',
          to_date: '2027-02-01',
          query: titleQuery,
        });
        expect((titleMiss.structuredContent as { notice: string }).notice).toBe(
          `No data releases matched "${titleQuery}" between 2027-01-01 and 2027-02-01. Broaden the query or widen from_date/to_date.`,
        );
      }

      // Zero-match real non-underscore and Comext dataset codes still append the reminder
      for (const codeQuery of ['tps00001', 'tgs00010', 'tai02', 'tqoe1c2', 'DS-045409']) {
        const nonUnderMiss = await runToolContract(eurostatListReleases, {
          from_date: '2027-01-01',
          to_date: '2027-02-01',
          query: codeQuery,
        });
        expect((nonUnderMiss.structuredContent as { notice: string }).notice).toBe(
          `No data releases matched "${codeQuery}" between 2027-01-01 and 2027-02-01. Broaden the query or widen from_date/to_date. ${expectedSentence}`,
        );
      }

      // Article-only code match with include_articles: false keeps include_articles: true guidance (no code-omission sentence)
      const hiddenCode = await runToolContract(eurostatListReleases, {
        from_date: '2025-03-01',
        to_date: '2025-03-31',
        query: 'sts_sepr_m',
      });
      expect(hiddenCode.structuredContent).toMatchObject({
        releases: [],
        totalMatches: 0,
        notice:
          'No data releases matched "sts_sepr_m" between 2025-03-01 and 2025-03-31. 1 non-data-release entry matched in this window; pass include_articles: true to include it.',
      });
      expect(textOf(hiddenCode.content)).toContain('include_articles: true');
      expect(textOf(hiddenCode.content)).not.toContain(expectedSentence);

      const shownCode = await runToolContract(eurostatListReleases, {
        from_date: '2025-03-01',
        to_date: '2025-03-31',
        query: 'sts_sepr_m',
        include_articles: true,
      });
      expect(shownCode.structuredContent).toMatchObject({
        totalMatches: 1,
        releases: [expect.objectContaining({ date: '2025-03-12' })],
      });
    } finally {
      http.restore();
    }
  });
});
