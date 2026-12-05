// @vitest-environment node
import { expect, it } from 'vitest';
import { claudeService } from '../../src/backend/claude';
import { StandInService } from '../../src/backend/service';
import { fakeApi } from './claudeStandIn';

const input = { model: 'fast', shared: 'LIST', prompt: 'ASK' };

it('records the original blocks but gives scripts the joined prompt on the stand-in', async () => {
  const service = new StandInService(({ prompt }) => prompt);
  await expect(service.complete(input)).resolves.toBe('LIST\n\nASK');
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
