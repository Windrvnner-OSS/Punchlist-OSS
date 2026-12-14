/**
 * North deletes a one-off chat's stored conversation after the answer (DELETE /v1/conversations/{id}). A test that
 * counts the requests of the calls it is about answers that cleanup here, so the cleanup is not counted.
 */
export const withoutCleanup = (fetch: typeof globalThis.fetch): typeof globalThis.fetch => async (url, init) =>
  init?.method === 'DELETE' && String(url).includes('/v1/conversations/') ? new Response('{}') : fetch(url, init);
