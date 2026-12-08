import { chained } from '../domain/errors';
import { errorChainText } from '../domain/result';
import { noted } from '../ports/errorNotes';
import { doubled } from './retry';

/**
 * A service that could not be reached, or stopped answering: it says so with `code: 'unreachable'` and keeps what the
 * network said as its cause. Node's fetch fails with "fetch failed" and the real code (ECONNREFUSED, ENOTFOUND, a TLS
 * fault) only in the cause, so the cause must stay on the error.
 */
export const unreachableError = (message: string, cause?: unknown): Error =>
  Object.assign(cause === undefined ? new Error(message) : chained(message, cause), { code: 'unreachable' as const });

/**
 * Let go of a reply's body that is not read. A stream that already failed repeats its failure when cancelled (a
 * TypeError), and that failure was reported when it was read; any other error is recorded.
 */
export function dropBody(reply: Response): void {
  const wasRead = reply.bodyUsed;
  reply.body?.cancel().catch((error: unknown) => {
    // a stream that failed while it was read repeats that failure (a TypeError) when cancelled
    if (!(wasRead && error instanceof TypeError)) noted(error, 'canceling a reply body');
  });
}

export const REQUEST_RETRY_FIRST_MS = 1000;
export const RETRY_AFTER_MAX_MS = 60_000;

/** Numeric service guidance uses seconds. Zero requests an immediate retry. */
export function retryAfterMs(seconds: unknown): number | undefined {
  if (typeof seconds !== 'number' && (typeof seconds !== 'string' || !seconds.trim())) return undefined;
  const value = Number(seconds);
  return Number.isFinite(value) && value >= 0 ? value * 1000 : undefined;
}

export function busy(status: number | undefined): boolean {
  return status === 408 || status === 429 || (status !== undefined && status >= 500);
}

export function busyWait(retry: number, firstMs: number, afterMs?: number): number {
  return afterMs === undefined ? doubled(firstMs, retry) : Math.min(afterMs, RETRY_AFTER_MAX_MS);
}

/** A 401 rejects the credential. A 403 denies only that request. */
export const credentialRefused = (status: number): boolean => status === 401;
export const permissionDenied = (status: number): boolean => status === 403;

/** A permission denial is known even when its optional details cannot be read (#1886). */
export async function readTextKeepingDenial(reply: Response): Promise<string> {
  try {
    return await reply.text();
  } catch (error) {
    if (permissionDenied(reply.status)) return unreadBody(error);
    throw error;
  }
}

/** What stands in a refusal's text when its body could not be read: the reason, so the error still carries it. */
export const unreadBody = (error: unknown): string => `(the reply could not be read: ${errorChainText(error)})`;

type RequestFailure = { name?: unknown; code?: unknown; cause?: unknown };

/** Fetch and the SDK can each wrap the underlying transport error. */
function failureChainMatches(error: unknown, matches: (failure: RequestFailure) => boolean): boolean {
  const seen = new Set<object>();
  while (typeof error === 'object' && error !== null && !seen.has(error)) {
    seen.add(error);
    const failure = error as RequestFailure;
    if (matches(failure)) return true;
    error = failure.cause;
  }
  return false;
}

/** A missed request deadline, unlike a disconnected socket, is not retried. */
export function requestAborted(error: unknown): boolean {
  return failureChainMatches(error, ({ name, code }) => name === 'AbortError' || name === 'TimeoutError'
    || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT');
}

/** Repeat reads, deletes and inference on a dropped connection. File creation and remote conversation turns
 * may already have changed server state, so only repeat them if they never connected (#454, #1886). */
export function retryDroppedRequest(error: unknown, method: string, inference = false): boolean {
  if (requestAborted(error)) return false;
  if (method === 'GET' || method === 'DELETE') return true;
  // Fetch also wraps redirects and invalid encodings, so check the socket error, not the wrapper.
  if (inference && failureChainMatches(error, ({ code }) =>
    code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET')) {
    return true;
  }
  const failure = error as RequestFailure | null | undefined;
  const code = (failure?.cause as RequestFailure | null | undefined)?.code ?? failure?.code;
  return /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$/.test(String(code));
}
