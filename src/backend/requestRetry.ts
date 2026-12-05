type RequestFailure = { name?: string; cause?: { code?: unknown }; code?: unknown } | null | undefined;

function failureCode(error: unknown): unknown {
  const failure = error as RequestFailure;
  return failure?.cause?.code ?? failure?.code;
}

/** A missed request deadline, unlike a disconnected socket, is not retried. */
export function requestAborted(error: unknown): boolean {
  const name = (error as RequestFailure)?.name;
  const code = failureCode(error);
  return name === 'AbortError' || name === 'TimeoutError'
    || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT';
}

/** Repeat reads, deletes and inference on a dropped connection. File creation and remote conversation turns
 * may already have changed server state, so only repeat them if they never connected (#454, #1886). */
export function retryDroppedRequest(error: unknown, method: string, inference = false): boolean {
  if (requestAborted(error)) return false;
  if (inference || method === 'GET' || method === 'DELETE') return true;
  return /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$/
    .test(String(failureCode(error)));
}
