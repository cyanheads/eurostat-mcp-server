/**
 * @fileoverview Classification of Eurostat HTTP and transport failures.
 * @module services/eurostat-outage
 */

import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

/** The status of a non-2xx response, even when the diagnostic body could not be read. */
export function fetchHttpStatus(error: unknown): number | undefined {
  if (!(error instanceof McpError) || error.data?.errorSource !== 'FetchHttpError') return;
  const { status } = error.data;
  return typeof status === 'number' ? status : undefined;
}

/** Network failures can occur before headers or while reading a successful response's body. */
export function isFetchNetworkFailure(error: unknown): error is McpError {
  return error instanceof McpError && error.data?.errorSource === 'FetchNetworkErrorWrapper';
}

/** HTTP answers retried by the framework's default policy. */
export function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status !== 501);
}

/**
 * True for a failure on the upstream's side: an HTTP 5xx answer, or a host that could
 * not be reached. A timeout, a 4xx, and a cancellation are not outages.
 */
function isUpstreamOutage(error: unknown): boolean {
  const status = fetchHttpStatus(error);
  return status === undefined ? isFetchNetworkFailure(error) : status >= 500;
}

/**
 * How an outage read, as a clause for a recovery hint: "answered HTTP 503" when the
 * error's `status` is a number, "could not be reached" when it carries none.
 */
export function outageAnswer(status: unknown): string {
  return typeof status === 'number' ? `answered HTTP ${status}` : 'could not be reached';
}

/**
 * The catalogue handles HTTP refusals separately because its URL carries no caller input.
 */
export function upstreamOutage(
  error: unknown,
  endpoint: string,
  request: string,
  data: Record<string, unknown>,
): McpError | undefined {
  return isUpstreamOutage(error) ? upstreamFault(error, endpoint, request, data) : undefined;
}

/**
 * An unmodeled HTTP answer or network failure, after any retries.
 * Caller cancellation, local timeouts and modeled domain errors pass through.
 */
export function upstreamFault(
  error: unknown,
  endpoint: string,
  request: string,
  data: Record<string, unknown>,
): McpError | undefined {
  if (!(error instanceof McpError)) return;
  const status = fetchHttpStatus(error);
  if (status !== undefined) {
    const { retryAfter, retryAttempts, retryable } = error.data ?? {};
    const attempts =
      typeof retryAttempts === 'number' ? ` (failed after ${retryAttempts} attempts)` : '';
    const validRetryAfter =
      typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter >= 0
        ? retryAfter
        : undefined;
    return serviceUnavailable(
      `${endpoint} answered HTTP ${status} to ${request}${attempts}.`,
      {
        reason: 'upstream_fault',
        ...data,
        status,
        retryable: retryable !== false && isTransientHttpStatus(status),
        ...(validRetryAfter !== undefined && { retryAfter: validRetryAfter }),
      },
      { cause: error },
    );
  }
  if (!isFetchNetworkFailure(error)) return;
  return serviceUnavailable(
    `${endpoint} could not be reached for ${request}: ${error.message}`,
    { reason: 'upstream_fault', ...data, retryable: true },
    { cause: error },
  );
}
