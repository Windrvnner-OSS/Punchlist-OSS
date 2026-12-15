import { expect, test, vi } from 'vitest';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { withMemoryDirectory } from '../../src/backend/memoryDirectory';
import { memoryToolSpec, runMemoryCommand } from '../../src/backend/memoryTool';
import { runMemoryConversation } from '../../src/backend/memoryLoop';
import { StandInService, type TokenUse } from '../../src/backend/service';

test('creates and views a topic in the same conversation before giving the answer', async () => {
  const create = { tool: 'memory', command: 'create', path: '/memories/price', file_text: 'USD 5 million' };
  const view = { tool: 'memory', command: 'view', path: '/memories/price' };
  const prompts: string[] = [];
  const service = new StandInService(({ prompt }) => {
    prompts.push(prompt);
    if (prompts.length === 1) return JSON.stringify(create);
    if (prompts.length === 2) return JSON.stringify(view);
    return 'The price is USD 5 million.';
  });
  const { result, changes } = await withMemoryDirectory([], (tool) => runMemoryConversation({
    service, model: 'standard', system: 'Use deal memory.', prompt: 'Remember the price.', tool,
  }));
  expect(prompts).toEqual([
    'Remember the price.',
    expect.stringContaining('/memories/price'),
    expect.stringContaining('USD 5 million'),
  ]);
  expect(service.conversationsBegun).toBe(1);
  expect(result).toEqual({ text: 'The price is USD 5 million.', turns: 3 });
  expect(changes).toEqual([{ topic: 'price', text: 'USD 5 million' }]);
});

test('sends the outcome of every call in a parallel batch', async () => {
  const left = { tool: 'memory', command: 'view', path: '/memories/left' };
  const right = { tool: 'memory', command: 'view', path: '/memories/right' };
  const service = new StandInService(({ prompt }) => {
    if (prompt === 'Read both.') return JSON.stringify([left, right]);
    expect(prompt).toContain('one');
    expect(prompt).toContain('two');
    return 'Both topics read.';
  });
  const topics = [{ topic: 'left', text: 'one' }, { topic: 'right', text: 'two' }];
  const { result } = await withMemoryDirectory(topics, (tool) => runMemoryConversation({
    service, model: 'standard', prompt: 'Read both.', tool,
  }));
  expect(result).toEqual({ text: 'Both topics read.', turns: 2 });
});

test('reports the usage from every model turn through the final reply', async () => {
  const service = new StandInService(({ prompt }) => prompt === 'Read the directory.'
    ? JSON.stringify({ tool: 'memory', command: 'view', path: '/memories' })
    : 'Final answer.');
  service.usageOf = ({ prompt }) => prompt === 'Read the directory.'
    ? { input: 12, output: 7 }
    : { input: 17, output: 4 };
  const usage: TokenUse[] = [];
  const { result } = await withMemoryDirectory([], (tool) => runMemoryConversation({
    service, model: 'standard', prompt: 'Read the directory.', tool, report: (use) => usage.push(use),
  }));
  expect(result).toEqual({ text: 'Final answer.', turns: 2 });
  expect(usage).toEqual([{ input: 12, output: 7 }, { input: 17, output: 4 }]);
});

test('does not resubmit tool results after a kept conversation fails ambiguously', async () => {
  const view = { tool: 'memory', command: 'view', path: '/memories/' };
  let continuations = 0;
  const service = new StandInService(({ prompt }) => {
    if (prompt === 'Read the directory.') return JSON.stringify(view);
    if (++continuations === 1) throw new Error('Provider did not confirm the turn.');
    return 'Unexpected replay.';
  });
  await expect(withMemoryDirectory([], (tool) => runMemoryConversation({
    service, model: 'standard', prompt: 'Read the directory.', tool, retry: { waitMs: 0 },
  }))).rejects.toThrow('Provider did not confirm the turn.');
  expect(continuations).toBe(1);
  expect(service.conversations.size).toBe(0);
});

test('rejects an inherited handler name without returning the filesystem handler', async () => {
  const { result } = await withMemoryDirectory([], (tool) => runMemoryCommand(tool, { command: 'valueOf' }));
  expect(result).toEqual({ text: 'Error: valueOf not implemented', isError: true });
});

test('feeds a command error back and lets the model correct it', async () => {
  const view = { tool: 'memory', command: 'view', path: '/memories/missing' };
  const service = new StandInService(({ prompt }) => {
    if (prompt === 'Find the price.') return JSON.stringify(view);
    if (prompt.includes('/memories/missing')) {
      expect(prompt).toMatch(/^Error:.*does not exist/);
      return JSON.stringify({ ...view, path: '/memories/price' });
    }
    expect(prompt).toContain('USD 5 million');
    return 'I found the price.';
  });
  const turns = vi.spyOn(service, 'converse');
  const notes: string[] = [];
  installErrorNotes(({ text }) => notes.push(text));
  try {
    const { result } = await withMemoryDirectory([{ topic: 'price', text: 'USD 5 million' }], (tool) =>
      runMemoryConversation({ service, model: 'standard', prompt: 'Find the price.', tool }));
    expect(result).toEqual({ text: 'I found the price.', turns: 3 });
    expect(turns.mock.calls[1][0].results).toEqual([{
      id: expect.any(String), text: expect.stringMatching(/^Error:.*does not exist/), isError: true,
    }]);
    expect(notes).toEqual([expect.stringContaining('The path /memories/missing does not exist')]);
  } finally {
    installErrorNotes(undefined);
  }
});

test('runs the last allowed turn’s calls without starting another turn', async () => {
  const create = { tool: 'memory', command: 'create', path: '/memories/price', file_text: 'USD 5 million' };
  const service = new StandInService(() => JSON.stringify(create));
  const { result, changes } = await withMemoryDirectory([], (tool) => runMemoryConversation({
    service, model: 'standard', prompt: 'Remember the price.', tool, maxIterations: 1,
  }));
  expect(result).toEqual({ text: '', turns: 1, capped: true });
  expect(changes).toEqual([{ topic: 'price', text: 'USD 5 million' }]);
  expect(service.calls).toHaveLength(1);
});

test('releases an empty opening conversation before retrying it', async () => {
  const service = new StandInService(() => service.conversationsBegun === 1 ? '' : 'Final answer.');
  const retry = { retries: 1, waitMs: 0 };
  const { result } = await withMemoryDirectory([], (tool) => runMemoryConversation({
    service, model: 'standard', prompt: 'Try again when empty.', tool, retry,
  }));
  expect(result).toEqual({ text: 'Final answer.', turns: 1 });
  expect(service.conversationsBegun).toBe(2);
  expect(service.conversations.size).toBe(0);
});

test('deletes only the selected text when str_replace omits new_str', async () => {
  const topics = [{ topic: 'price', text: 'Price: USD 5 million (draft)' }];
  const { result, changes } = await withMemoryDirectory(topics, (tool) => runMemoryCommand(tool, {
    command: 'str_replace', path: '/memories/price', old_str: ' (draft)',
  }));
  expect(result.isError).toBe(false);
  expect(changes).toEqual([{ topic: 'price', text: 'Price: USD 5 million' }]);
});

test('declares each memory function command with its own required and optional fields', () => {
  const expected = [
    { name: 'view', required: ['path'], optional: ['view_range'] },
    { name: 'create', required: ['path', 'file_text'], optional: [] },
    { name: 'str_replace', required: ['path', 'old_str'], optional: ['new_str'] },
    { name: 'insert', required: ['path', 'insert_line', 'insert_text'], optional: [] },
    { name: 'delete', required: ['path'], optional: [] },
    { name: 'rename', required: ['old_path', 'new_path'], optional: [] },
  ];
  const schemas = memoryToolSpec.parameters.oneOf as {
    properties: { command: { const: string } };
    required: string[];
    additionalProperties: boolean;
  }[];
  expect(schemas.map(({ properties, required, additionalProperties }) => ({
    name: properties.command.const,
    required: required.filter((field) => field !== 'command'),
    optional: Object.keys(properties).filter((field) => !required.includes(field)),
    additionalProperties,
  }))).toEqual(expected.map((schema) => ({ ...schema, additionalProperties: false })));
});
