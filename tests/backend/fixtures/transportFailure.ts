/** Fetch can lose a reply either before receiving the headers or while reading its body. */
export const DROP_PHASES = ['before headers', 'in the body'] as const;

export function dropReply(phase: (typeof DROP_PHASES)[number], reply: Response): Response {
  if (phase === 'before headers') throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
  return failedBody(new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } }), reply);
}

export function failedBody(error: Error, reply: Response): Response {
  const body = new ReadableStream({ start: (controller) => controller.error(error) });
  return new Response(body, reply);
}

export function timedOutBody(reply: Response): Response {
  return failedBody(new TypeError('terminated', { cause: { code: 'UND_ERR_BODY_TIMEOUT' } }), reply);
}
