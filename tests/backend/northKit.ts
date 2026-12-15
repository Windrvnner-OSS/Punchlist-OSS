/**
 * Shared by the North connector tests. North deletes a one-off chat's stored conversation after the answer
 * (DELETE /v1/conversations/{id}); a test that counts the requests of the calls it is about answers that cleanup with
 * `withoutCleanup`, so the cleanup is not counted.
 */
export const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };

export const withoutCleanup = (fetch: typeof globalThis.fetch): typeof globalThis.fetch => async (url, init) =>
  init?.method === 'DELETE' && String(url).includes('/v1/conversations/') ? new Response('{}') : fetch(url, init);

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});

/** a finished chat reply in a stored conversation */
export const answer = () => json({
  conversation_id: 'conv_1', finish_reason: 'COMPLETE', messages: [{ role: 'assistant', content: 'second answer' }],
});
