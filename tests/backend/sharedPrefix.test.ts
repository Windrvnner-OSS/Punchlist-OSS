// @vitest-environment node
import { expect, it } from 'vitest';
import { claudeService } from '../../src/backend/claude';
import { StandInService, withJoinedShared } from '../../src/backend/service';
import { fakeApi } from './claudeStandIn';

const input = { model: 'fast', shared: 'LIST', prompt: 'ASK' };

it('joins shared and prompt for a service that does not cache', async () => {
  const service = new StandInService();
  await service.complete(withJoinedShared(input, service.cachesPrefix === true));
  expect(service.calls).toEqual([{ model: 'fast', prompt: 'LIST\n\nASK' }]);
});

it('passes shared on for a service that caches', async () => {
  const service = new StandInService();
  service.cachesPrefix = true;
  await service.complete(withJoinedShared(input, service.cachesPrefix));
  expect(service.calls).toEqual([input]);
});

it('marks only the shared Claude block for caching, before documents and the question', async () => {
  const api = fakeApi();
  const service = claudeService({ key: 'test', fetch: api.fetch });
  const bytes = new TextEncoder().encode('%PDF-1.7 a page');
  const id = await service.upload({ name: 'Agreement.pdf', bytes });
  await service.complete({ ...input, files: [id] });
  await service.complete({ model: 'fast', prompt: 'ASK' });
  expect(api.sent[0].messages).toEqual([{ role: 'user', content: [
    { type: 'text', text: 'LIST', cache_control: { type: 'ephemeral' } },
    { type: 'document', source: { type: 'file', file_id: id }, title: 'Agreement.pdf' },
    { type: 'text', text: 'ASK' },
  ] }]);
  expect(JSON.stringify(api.sent[1])).not.toContain('cache_control');
});

it('advertises prefix caching only for the direct Claude API', () => {
  const direct = claudeService({ key: 'test' });
  const cloud = claudeService({ key: 'test', transport: {
    messages: async () => { throw new Error('Unexpected model call'); },
    checkSignIn: async () => {},
    parts: () => [],
    upload: async () => 'file_1',
    remove: async () => {},
    list: async () => [],
  } });
  expect(direct.cachesPrefix).toBe(true);
  expect(cloud.cachesPrefix).toBeUndefined();
});

it('sends no cache block for an empty shared text', async () => {
  const api = fakeApi();
  const service = claudeService({ key: 'test', fetch: api.fetch });
  await service.complete({ model: 'fast', shared: '', prompt: 'ASK' });
  expect(JSON.stringify(api.sent[0])).not.toContain('cache_control');
});

it('counts cache reads and writes as input tokens', async () => {
  const usage = { cache_read_input_tokens: 700, cache_creation_input_tokens: 40 };
  const api = fakeApi([{ text: 'ok', usage }]);
  const service = claudeService({ key: 'test', fetch: api.fetch });
  await service.complete(input);
  expect(service.use.input).toBe(10 + 700 + 40);
});
