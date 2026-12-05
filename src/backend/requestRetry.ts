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
