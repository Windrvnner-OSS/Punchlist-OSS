// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { namedFailure } from '../../src/backend/aiFailure';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import { tokenHolder } from '../../src/backend/signInToken';
import { claudeTestService } from './claudeTestService';
import { fakeApi } from './claudeStandIn';

const models = { fast: 'fast', standard: 'standard', thorough: 'thorough' };

const services = {
  openai: (fetch: typeof globalThis.fetch, retries = 0) =>
    openAiService({ base: 'https://model.example/v1', models, key: 'key', fetch, maxRetries: retries, retryMs: 1 }),
  north: (fetch: typeof globalThis.fetch, retries = 0) => northService({
    address: 'https://model.example', models, token: tokenHolder({ token: 'key' }), fetch,
    busyTries: retries + 1, sleep: async () => {},
  }),
  claude: (fetch: typeof globalThis.fetch, retries = 0) =>
    claudeTestService(fakeApi(), { fetch, maxRetries: retries }),
};

describe.each(Object.entries(services))('%s file deletion (#2291)', (_provider, service) => {
  it.each([
    { status: 200 },
    { status: 200, contentType: 'application/json' },
    { status: 204 },
  ])('confirms a bodyless HTTP $status delete ($contentType) by retrieving the same file', async (reply) => {
    const requests: string[] = [];
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const path = new URL(String(url)).pathname;
      const method = init?.method ?? 'GET';
      requests.push(`${method} ${path.slice(path.indexOf('/files/'))}`);
      if (method === 'DELETE') {
        const headers = reply.contentType ? { 'content-type': reply.contentType } : undefined;
        return new Response(null, { status: reply.status, headers });
      }
      return Response.json({ error: { message: 'File not found' } }, { status: 404 });
    };
    await expect(service(fetch).remove('file-1')).resolves.toBeUndefined();
    expect(requests).toEqual(['DELETE /files/file-1', 'GET /files/file-1']);
  });
});

describe.each(Object.entries(services))(
  '%s unreadable delete reply (#2291)', (provider, service) => {
    it.each([404, 200])('looks up the same file and only confirms absence on 404 (GET %s)', async (status) => {
      const requests: string[] = [];
      const fetch: typeof globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        const method = init?.method ?? 'GET';
        requests.push(`${method} ${path.slice(path.indexOf('/files/'))}`);
        if (method === 'DELETE') return new Response('unreadable deletion receipt');
        return Response.json({ id: 'file-1', filename: 'Note.pdf' }, { status });
      };
      const removed = service(fetch).remove('file-1');
      if (status === 404) await expect(removed).resolves.toBeUndefined();
      else await expect(removed).rejects.toThrow('unreadable deletion receipt');
      expect(requests).toEqual(['DELETE /files/file-1', 'GET /files/file-1']);
    });
    it('names the provider, model, file, and HTTP receipt when deletion keeps returning empty', async () => {
      vi.useFakeTimers();
      try {
        const requests: string[] = [];
        const fetch: typeof globalThis.fetch = async (_url, init) => {
          const method = init?.method ?? 'GET';
          requests.push(method);
          if (method === 'DELETE') return new Response(null, { status: 204, statusText: 'No Content' });
          return Response.json({ id: 'file-1' });
        };
        const removal = service(fetch, 1).remove('file-1').catch((error) => {
          throw namedFailure(error, 'model-1');
        });
        const failure = expect(removal).rejects.toMatchObject({
          provider, model: 'model-1', status: 204,
          message: expect.stringMatching(/file-1.*HTTP 204 No Content.*empty/i),
          cause: expect.objectContaining({ cause: '' }),
        });
        await vi.runAllTimersAsync();
        await failure;
        expect(requests).toEqual(['DELETE', 'GET', 'DELETE', 'GET']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('retries the deletion when the lookup still finds the file', async () => {
      vi.useFakeTimers();
      try {
        const requests: string[] = [];
        const fetch: typeof globalThis.fetch = async (_url, init) => {
          const method = init?.method ?? 'GET';
          requests.push(method);
          if (method === 'GET') return Response.json({ id: 'file-1' });
          if (requests.length === 1) return new Response(null, { status: 204 });
          return Response.json({ id: 'file-1' });
        };
        const removal = expect(service(fetch, 1).remove('file-1')).resolves.toBeUndefined();
        await vi.runAllTimersAsync();
        await removal;
        expect(requests).toEqual(['DELETE', 'GET', 'DELETE']);
      } finally {
        vi.useRealTimers();
      }
    });
  },
);
