import { expect, it } from 'vitest';
import { withMemoryDirectory } from '../../src/backend/memoryDirectory';
import { runMemoryConversation } from '../../src/backend/memoryLoop';
import { openAiService } from '../../src/backend/openai';
import { fakeServer } from './openaiStandIn';

const APIS = ['responses', 'chat'] as const;

function svc(server: ReturnType<typeof fakeServer>, api: (typeof APIS)[number] = 'responses') {
  return openAiService({
    base: 'https://models.example/v1/', key: 'fixture-key', fetch: server.fetch, api,
    models: { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' },
  });
}

it.each(APIS)('allows a final answer alongside function memory on %s', async (api) => {
  const server = fakeServer({ replies: [
    { call: { name: 'memory', args: { command: 'view', path: '/memories/missing' } } },
    { text: 'Final answer.' },
  ] });
  const service = svc(server, api);
  const { result } = await withMemoryDirectory([], (tool) => runMemoryConversation({
    service, model: 'standard', prompt: 'Look in memory.', tool,
  }));
  expect(result.text).toBe('Final answer.');
  const [first, second] = server.sent.map(({ body }) => body);
  const definition = api === 'responses' ? first.tools[0] : first.tools[0].function;
  expect(first.tool_choice).toBe('auto');
  expect(first.tools[0].type).toBe('function');
  expect(definition).toMatchObject({ name: 'memory', parameters: { type: 'object' } });
  expect(definition).not.toHaveProperty('native');
  if (api === 'responses') {
    expect(definition.strict).toBe(false);
    expect(second.input).toEqual([expect.objectContaining({
      type: 'function_call_output', call_id: expect.any(String),
      output: expect.stringMatching(/^Error:.*missing/),
    })]);
  } else {
    expect(second.messages.at(-1)).toEqual({
      role: 'tool', tool_call_id: expect.any(String), content: expect.stringMatching(/^Error:.*missing/),
    });
  }
});

it('refuses an unexpected tool name even when its arguments are a valid memory command', async () => {
  const server = fakeServer({ replies: [
    { call: { name: 'unexpected', args: { command: 'create', path: '/memories/price', file_text: 'USD 5 million' } } },
    { text: 'Final answer.' },
  ] });
  const { changes } = await withMemoryDirectory([], (tool) => runMemoryConversation({
    service: svc(server), model: 'standard', prompt: 'Look in memory.', tool,
  }));
  expect(changes).toEqual([]);
  expect(server.sent[1].body.input[0]).toMatchObject({
    type: 'function_call_output', output: expect.stringMatching(/^Error:.*unexpected/),
  });
});
