/**
 * @fileoverview Unit tests for Eurostat HTTP and transport failure classification.
 * @module tests/services/eurostat-outage.test
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  requestCancelled,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchHttpStatus,
  isFetchNetworkFailure,
  isTransientHttpStatus,
  outageAnswer,
  upstreamFault,
  upstreamOutage,
} from '@/services/eurostat-outage.js';

function makeFetchHttpError(status: number, extra: Record<string, unknown> = {}): McpError {
  return new McpError(
    status === 429 ? JsonRpcErrorCode.RateLimited : JsonRpcErrorCode.ServiceUnavailable,
    `Fetch failed. Status: ${status}`,
    {
      status,
      statusCode: status,
      errorSource: 'FetchHttpError',
      ...extra,
    },
  );
}

describe('eurostat-outage helpers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('extracts HTTP status only from FetchHttpError McpErrors', () => {
    expect(fetchHttpStatus(makeFetchHttpError(503))).toBe(503);
    expect(fetchHttpStatus(serviceUnavailable('down', { status: 503 }))).toBeUndefined();
    expect(fetchHttpStatus(new Error('HTTP 503'))).toBeUndefined();
  });

  it('identifies FetchNetworkErrorWrapper failures', () => {
    const netErr = serviceUnavailable('Network error', { errorSource: 'FetchNetworkErrorWrapper' });
    expect(isFetchNetworkFailure(netErr)).toBe(true);
    expect(isFetchNetworkFailure(makeFetchHttpError(503))).toBe(false);
    expect(isFetchNetworkFailure(new Error('ECONNREFUSED'))).toBe(false);
  });

  it('classifies transient HTTP statuses', () => {
    for (const status of [408, 425, 429, 500, 502, 503, 504]) {
      expect(isTransientHttpStatus(status)).toBe(true);
    }
    for (const status of [400, 401, 403, 404, 422, 501]) {
      expect(isTransientHttpStatus(status)).toBe(false);
    }
  });

  it('formats outageAnswer from numeric status or missing status', () => {
    expect(outageAnswer(503)).toBe('answered HTTP 503');
    expect(outageAnswer(undefined)).toBe('could not be reached');
    expect(outageAnswer('503')).toBe('could not be reached');
  });

  it('upstreamOutage wraps 5xx and network failures but ignores 4xx, timeouts, and cancellations', () => {
    const wrapped503 = upstreamOutage(makeFetchHttpError(503), 'Eurostat', 'test', {});
    expect(wrapped503?.data).toMatchObject({
      reason: 'upstream_fault',
      status: 503,
      retryable: true,
    });

    const netErr = serviceUnavailable('ECONNREFUSED', { errorSource: 'FetchNetworkErrorWrapper' });
    const wrappedNet = upstreamOutage(netErr, 'Eurostat', 'test', {});
    expect(wrappedNet?.data).toMatchObject({ reason: 'upstream_fault', retryable: true });

    expect(upstreamOutage(makeFetchHttpError(404), 'Eurostat', 'test', {})).toBeUndefined();
    expect(upstreamOutage(makeFetchHttpError(429), 'Eurostat', 'test', {})).toBeUndefined();
    expect(upstreamOutage(timeout('timed out'), 'Eurostat', 'test', {})).toBeUndefined();
    expect(upstreamOutage(requestCancelled('cancelled'), 'Eurostat', 'test', {})).toBeUndefined();
  });
});

describe('upstreamFault', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('preserves whole-second retryAfter on HTTP 429 and 503 responses', () => {
    const rateLimitedErr = makeFetchHttpError(429, { retryAfter: 45, retryAttempts: 4 });
    const fault429 = upstreamFault(rateLimitedErr, 'Eurostat calendar', '2027-01', {
      fromDate: '2027-01-01',
    });
    expect(fault429?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(fault429?.message).toBe(
      'Eurostat calendar answered HTTP 429 to 2027-01 (failed after 4 attempts).',
    );
    expect(fault429?.data).toEqual({
      reason: 'upstream_fault',
      fromDate: '2027-01-01',
      status: 429,
      retryable: true,
      retryAfter: 45,
    });
    expect(fault429?.cause).toBe(rateLimitedErr);

    const fault503 = upstreamFault(
      makeFetchHttpError(503, { retryAfter: 120 }),
      'Eurostat calendar',
      '2027-01',
      {},
    );
    expect(fault503?.data).toMatchObject({
      reason: 'upstream_fault',
      status: 503,
      retryable: true,
      retryAfter: 120,
    });

    const faultZero = upstreamFault(
      makeFetchHttpError(429, { retryAfter: 0 }),
      'Eurostat calendar',
      '2027-01',
      {},
    );
    expect(faultZero?.data).toMatchObject({ retryAfter: 0, retryable: true });
  });

  it('omits retryAfter when absent or invalid', () => {
    for (const extra of [
      {},
      { retryAfter: '45' },
      { retryAfter: -1 },
      { retryAfter: Number.NaN },
      { retryAfter: Number.POSITIVE_INFINITY },
    ]) {
      const fault = upstreamFault(makeFetchHttpError(429, extra), 'Eurostat', 'req', {});
      expect(fault?.data).not.toHaveProperty('retryAfter');
    }
  });

  it('marks non-transient statuses and retryable:false responses as not retryable', () => {
    expect(upstreamFault(makeFetchHttpError(400), 'Eurostat', 'req', {})?.data?.retryable).toBe(
      false,
    );
    expect(
      upstreamFault(makeFetchHttpError(501, { retryable: false }), 'Eurostat', 'req', {})?.data
        ?.retryable,
    ).toBe(false);
  });

  it('carries Retry-After from fetchWithTimeout through upstreamFault onto both tool error surfaces', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T19:00:00Z'));

    const http = createFetchMock([
      {
        match: 'https://example.test/calendar',
        respond: new Response('Quota Exhausted', {
          status: 429,
          headers: { 'Retry-After': 'Mon, 28 Dec 2026 19:01:30 GMT' },
        }),
      },
    ]);
    http.install();

    const probeTool = tool('probe_outage', {
      description: 'Test probe for upstreamFault retryAfter wire parity.',
      annotations: { readOnlyHint: true },
      input: z.object({}),
      output: z.object({ ok: z.boolean().describe('Always true on success.') }),
      errors: [
        {
          reason: 'upstream_fault',
          code: JsonRpcErrorCode.ServiceUnavailable,
          when: 'Upstream rate-limited the request.',
          recovery: 'Wait before retrying the upstream calendar request.',
          thrownBy: 'service',
        },
      ],
      async handler(_input, ctx) {
        try {
          await fetchWithTimeout('https://example.test/calendar', 5_000, ctx, {
            signal: ctx.signal,
          });
        } catch (error) {
          throw upstreamFault(error, 'Test endpoint', 'the probe', {}) ?? error;
        }
        return { ok: true };
      },
      format: (result) => [{ type: 'text', text: String(result.ok) }],
    });

    try {
      const ctx = createMockContext();
      await expect(
        fetchWithTimeout('https://example.test/calendar', 5_000, ctx, { signal: ctx.signal }),
      ).rejects.toMatchObject({ data: { status: 429, retryAfter: 90 } });

      const result = await runToolContract(probeTool, {});
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            reason: 'upstream_fault',
            status: 429,
            retryable: true,
            retryAfter: 90,
          },
        },
      });
      const text = result.content.map((b) => ('text' in b ? b.text : '')).join('\n');
      expect(text).toContain('retry after 90 s');
    } finally {
      http.restore();
    }
  });
});
