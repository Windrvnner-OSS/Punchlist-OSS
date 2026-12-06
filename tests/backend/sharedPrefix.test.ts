// @vitest-environment node
import { expect, it } from 'vitest';
import { claudeService } from '../../src/backend/claude';
import { cloudClaudeService } from '../../src/backend/cloudClaude';
import { northService } from '../../src/backend/north';
import { openAiService } from '../../src/backend/openai';
import { StandInService } from '../../src/backend/service';
import { tokenHolder } from '../../src/backend/signInToken';
import { fakeApi } from './claudeStandIn';
import { fakeServer } from './openaiStandIn';

const input = { model: 'fast', shared: 'LIST', prompt: 'ASK' };
const models = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };

it.each(['responses', 'chat'] as const)('sends the shared prefix exactly once on compatible %s', async (api) => {
  const server = fakeServer();
  const service = openAiService({ api, base: 'https://models.example/v1', key: 'test', models, fetch: server.fetch });
  const recorded: number[] = [];
  await service.complete(input, undefined, (chars) => recorded.push(chars));
  const body = server.sent[0].body;
  if (api === 'responses') {
    expect(body.input).toEqual([{ role: 'user', content: [{ type: 'input_text', text: 'LIST\n\nASK' }] }]);
  } else {
    expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'LIST\n\nASK' }] }]);
  }
  expect(recorded).toEqual([9]);
});

it('sends the shared prefix exactly once on North', async () => {
  const messages: unknown[] = [];
  const service = northService({
    address: 'https://models.example', token: tokenHolder({ token: 'test' }), models,
    fetch: async (_url, init) => {
      messages.push(JSON.parse(String(init?.body)).messages);
      return Response.json({ messages: [{ role: 'assistant', content: 'ok' }], finish_reason: 'COMPLETE' });
    },
  });
  const recorded: number[] = [];
  await expect(service.complete(input, undefined, (chars) => recorded.push(chars))).resolves.toBe('ok');
  expect(messages).toEqual([[{ role: 'user', content: 'LIST\n\nASK' }]]);
  expect(recorded).toEqual([9]);
});

it('sends the shared prefix as ordinary prompt text on cloud Claude', async () => {
  const payloads: unknown[] = [];
  const service = cloudClaudeService({
    route: { provider: 'bedrock', region: 'us-east-1' }, address: 'https://models.example',
    key: tokenHolder({ token: 'test' }), models,
    fetch: async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body)));
      return Response.json({
        content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 },
      });
    },
  });
  const recorded: number[] = [];
  await expect(service.complete(input, undefined, (chars) => recorded.push(chars))).resolves.toBe('ok');
  expect(payloads).toEqual([{
    anthropic_version: 'bedrock-2023-05-31', max_tokens: 32_000,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'LIST\n\nASK' }] }],
  }]);
  expect(recorded).toEqual([9]);
});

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
