import { control } from '../control';
import { expected, withoutSecrets } from '../domain/errors';
import { errorText } from '../domain/result';
import { noted } from '../ports/errorNotes';
import { ModelError, type ModelErrorFields } from './modelError';
import { trackTransportDiagnostic } from './callTrace';
import { noteRequestRetry, redactedCause, type RequestIdentity } from './requestDiagnostics';
import { doubled } from './retry';
import { retryWaitFor } from './sleep';
import { untilStopped } from './stopped';

/**
 * A service that could not be reached, or stopped answering: it says so with `code: 'unreachable'` and keeps what the
 * network said as its cause. Node's fetch fails with "fetch failed" and the real code (ECONNREFUSED, ENOTFOUND, a TLS
 * fault) only in the cause, so the cause must stay on the error.
 */
export const unreachableError = (message: string, cause?: unknown, fields?: ModelErrorFields): ModelError =>
  new ModelError(message, cause, { ...fields, code: 'unreachable' });

/**
 * Let go of a reply's body that is not read. A body whose read already failed was reported there, so it is left
 * alone; any failure to cancel an unread body is recorded.
 */
export function dropBody(reply: Response): void {
  if (reply.bodyUsed) return;
  reply.body?.cancel().catch((error: unknown) => noted(error, 'canceling a reply body'));
}

/** Every request retries on the control's retry pacing unless the caller supplies its own wait. */
export function retryFirstMs(override?: number): number {
  return override ?? control.timings.aiRetryWait;
}

export const RETRY_AFTER_MAX_MS = 60_000;

/** Numeric guidance uses seconds. HTTP dates name the next retry time. */
export function retryAfterMs(seconds: unknown, now = Date.now()): number | undefined {
  if (typeof seconds !== 'number' && (typeof seconds !== 'string' || !seconds.trim())) return undefined;
  const value = Number(seconds);
  if (!Number.isNaN(value)) return Number.isFinite(value) && value >= 0 ? value * 1000 : undefined;
  if (typeof seconds !== 'string') return undefined;
  const delay = Date.parse(seconds) - now;
  return Number.isFinite(delay) && delay >= 0 ? delay : undefined;
}

export function retryDelayMs(headers: Headers, now = Date.now(), milliseconds = false): number | undefined {
  const hint = milliseconds ? headers.get('retry-after-ms') : null;
  const delay = hint?.trim() ? Number(hint) : NaN;
  const after = Number.isFinite(delay) && delay >= 0 ? delay : retryAfterMs(headers.get('retry-after'), now);
  return after === undefined ? undefined : Math.min(after, RETRY_AFTER_MAX_MS);
}

export function shouldRetry(status: number | undefined, headers: Headers): boolean {
  const hint = headers.get('x-should-retry');
  if (hint === 'true') return true;
  if (hint === 'false') return false;
  return busy(status);
}

export function busy(status: number | undefined): boolean {
  return status === 408 || status === 409 || status === 429 || (status !== undefined && status >= 500 && status < 600);
}

function busyWait(retry: number, firstMs: number, afterMs?: number): number {
  return afterMs === undefined ? doubled(firstMs, retry) : Math.min(afterMs, RETRY_AFTER_MAX_MS);
}

/** A 401 rejects the credential. A 403 denies only that request. */
export const credentialRefused = (status: number): boolean => status === 401;
export const permissionDenied = (status: number): boolean => status === 403;

/** A permission denial is known even when its optional details cannot be read (#1886). */
export function readTextKeepingDenial(reply: Response): Promise<string> {
  return readTextKeepingRefusal(reply, permissionDenied(reply.status));
}

/** An unreadable body does not erase a known HTTP refusal. */
export function readTextKeepingRefusal(
  reply: Response, keepStatus = !reply.ok, signal?: AbortSignal,
): Promise<string> {
  return keepStatus ? readDiagnosticText(reply, signal) : reply.text();
}

/** Keep the reason a diagnostic read failed or was cut, even if the stream ignores the attempt signal. */
export function readDiagnosticText(
  reply: Response, signal?: AbortSignal, onUnread = unreadBody,
): Promise<string> {
  return untilStopped(reply.text().catch(onUnread), signal, onUnread);
}

/** What stands in a refusal's text when its body could not be read: the reason, so the error still carries it. */
export const unreadBody = (error: unknown): string => `(the reply could not be read: ${errorText(error)})`;

/**
 * A refused credential, with what the provider's reply said (redacted) as its cause. The call is retried after a new
 * sign-in, so the words are kept with the refusal, never dropped (#2039). An unreadable body says why.
 */
export async function refusedCredential(
  reply: Response, secrets: string[], signal?: AbortSignal,
): Promise<ModelError> {
  const text = await readDiagnosticText(reply, signal);
  const said = withoutSecrets(text, secrets);
  return new ModelError(`HTTP ${reply.status}: credential refused`, said ? new Error(said) : undefined, {
    status: reply.status,
  });
}

type RequestFailure = { name?: unknown; code?: unknown; cause?: unknown };

/** Fetch and SDK wrappers can stack. A non-object cause ends transport matching and has no code. */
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
  return failureChainMatches(error, ({ code }) => typeof code === 'string' && connectCodes.has(code));
}

const connectCodes = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
]);

export type RetryAttempt<T> =
  | { kind: 'done'; value: T }
  | { kind: 'renew'; error: Error | Promise<Error>; reset?: boolean; secrets?: string[] }
  | { kind: 'busy' | 'drop'; error: Error; after?: number; secrets?: string[] };

interface RequestRetries extends RequestIdentity {
  tries: number;
  dropTries?: number;
  firstMs: number;
  busyCapMs?: number;
  method?: string;
  wait?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** A 401 is enough to renew. Reading its diagnostic must not hold up the next attempt (#2039). */
function recordRenewal(result: Extract<RetryAttempt<unknown>, { kind: 'renew' }>, options: RequestRetries) {
  const record = (error: unknown) => noteRequestRetry(error, options, result.secrets);
  if (result.error instanceof Promise) trackTransportDiagnostic(result.error.then(record, record));
  else record(result.error);
}

/** Apply the connector's busy cap and only jitter waits the provider did not specify. */
function retryDelay(
  result: Extract<RetryAttempt<unknown>, { kind: 'busy' | 'drop' }>,
  count: number, options: RequestRetries, random: () => number,
): number {
  const next = busyWait(count, options.firstMs, result.after);
  const delay = result.kind === 'busy' ? Math.min(next, options.busyCapMs ?? next) : next;
  return result.after === undefined ? delay * (1 - random() / 4) : delay;
}

/** Connectors own their attempts and budgets. Only North counts drops separately from busy replies. */
export async function retrying<T>(attempt: () => Promise<RetryAttempt<T>>, options: RequestRetries): Promise<T> {
  const wait = retryWaitFor(options.method, options.wait);
  const random = options.random ?? Math.random;
  let tries = 0;
  let drops = 0;
  for (;;) {
    const result = await attempt();
    if (result.kind === 'done') return result.value;
    if (result.kind === 'renew') {
      recordRenewal(result, options);
      if (result.reset) tries = 0;
      continue;
    }
    const separate = result.kind === 'drop' && options.dropTries !== undefined;
    const count = separate ? drops++ : tries++;
    const budget = (separate ? options.dropTries : options.tries) ?? options.tries;
    if (count >= budget) {
      throw result.secrets?.length ? redactedCause(result.error, result.secrets) : result.error;
    }
    noteRequestRetry(result.error, options, result.secrets);
    await wait(retryDelay(result, count, options, random));
  }
}

/** A successful proxy page is a failed call, not an unreachable service. */
export function readJsonBody<T>(
  text: string, secrets: string[] = [], receipt?: Pick<Response, 'status' | 'statusText'>,
): T {
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    expected(error, SyntaxError);
  }
  const said = withoutSecrets(text, secrets);
  if (!receipt) throw new ModelError(said, said);
  const { status, statusText } = receipt;
  const http = statusText ? `HTTP ${status} ${statusText}` : `HTTP ${status}`;
  throw new ModelError(`${http}: ${said || 'empty delete reply'}`, said, { status });
}

async function fileIsMissing(lookup: () => Promise<unknown>, missing: (error: unknown) => boolean): Promise<boolean> {
  try {
    await lookup();
    return false;
  } catch (error) {
    noted(error, 'checking the file after an unreadable delete receipt');
    return missing(error);
  }
}

/** An unreadable delete receipt can be confirmed by looking up the exact file (#2291). */
export async function confirmFileDeletion(
  fileId: string, remove: () => Promise<unknown>, lookup: () => Promise<unknown>, missing: (error: unknown) => boolean,
  retries: Pick<RequestRetries, 'provider' | 'tries' | 'firstMs' | 'wait'>,
): Promise<void> {
  return retrying<void>(async () => {
    try {
      await remove();
    } catch (error) {
      if (missing(error)) {
        noted(error, 'removing a file that is already gone');
      } else {
        if (!(error instanceof ModelError) || error.code !== undefined ||
          error.status === undefined || error.status < 200 || error.status >= 300) throw error;
        const failure = new ModelError(`Could not delete file "${fileId}": ${error.message}`, error);
        const diagnostic = Object.assign(failure, { provider: retries.provider });
        if (!await fileIsMissing(lookup, missing)) return { kind: 'drop', error: diagnostic };
        noted(diagnostic, 'reading a receipt for a confirmed file deletion');
      }
    }
    return { kind: 'done', value: undefined };
  }, { ...retries, method: 'DELETE' });
}
