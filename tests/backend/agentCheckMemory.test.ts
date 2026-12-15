// @vitest-environment node
import { expect, it } from 'vitest';
import type { AgentKit, TalkAsk, ToolMode } from '../../src/backend/agentKit';
import { replyOfCall, toolCall } from '../../src/backend/service';
import { agent, answerOf, ITEM, kitWith, question } from './agentCheckToolsKit';
import { FA, lockupChecklist, setup, val } from './aiKit';
import { recordsIn } from './reviewKit';

const text = 'Historical facility was 80 million.';
const updated = 'Historical facility was 90 million.';
const path = '/memories/facility';
const memory = [{ topic: 'facility', text }];
const view = { tool: 'memory', command: 'view', path: '/memories' };
const read = { tool: 'memory', command: 'view', path };
const edit = { tool: 'memory', command: 'str_replace', path, old_str: '80', new_str: '90' };
const item = { id: ITEM, result: 'gap', where: [], need: 'Current credit agreement' };

function scriptCheck(mode: ToolMode, replies: Record<string, unknown>[], asked: TalkAsk[]): Partial<AgentKit> {
  return {
    toolMode: () => mode,
    talk: async (ask) => {
      const turn = asked.push(ask);
      const reply = replies[turn - 1];
      if (mode === 'inline') return { reply, conversation: 'check' };
      const { tool = 'answer', ...args } = reply;
      const call = toolCall(String(turn), String(tool), args);
      return { reply: replyOfCall(call), conversation: 'check', calls: [call.id] };
    },
  };
}

it.each<ToolMode>(['inline', 'native', 'hybrid'])('checks with memory in %s mode', async (mode) => {
  const asked: TalkAsk[] = [];
  const { kit } = kitWith(() => null, scriptCheck(mode, [view, read, edit, answerOf(item)], asked));
  const checked = await agent(kit, 4).check(question({ memory }));

  expect(asked).toHaveLength(4);
  expect(asked[0].system).toContain('/memories');
  expect(asked[0].prompt).not.toContain(text);
  expect(asked[0].system).not.toContain(text);
  if (mode !== 'inline') expect(asked[0].tools?.map(({ name }) => name)).toContain('memory');
  const given = (turn: number) => asked[turn].results?.[0]?.text ?? asked[turn].prompt;
  expect(given(1)).toContain(path);
  expect(given(2)).toContain(text);
  expect(asked[3].prompt).toContain('This is turn 4 of at most 4.');
  expect(checked.outcome).toBe('answered');
  expect(checked.items).toEqual([{ ...item, labels: [] }]);
  expect(checked.memory).toEqual([{ topic: 'facility', text: updated }]);
  expect(memory).toEqual([{ topic: 'facility', text }]);
});

it.each<ToolMode>(['inline', 'native', 'hybrid'])('continues CHECK after SDK errors in %s mode', async (mode) => {
  const asked: TalkAsk[] = [];
  const missing = { ...read, path: '/memories/missing' };
  const queries = ['Credit', ...Array.from({ length: 16 }, (_, i) => `Facility term ${i + 1}`)];
  const searches = queries.map((query) => ({ tool: 'find', query }));
  const replies = [missing, missing, ...searches, answerOf(item)];
  const { kit } = kitWith(() => null, {
    ...scriptCheck(mode, replies, asked),
    memoryTopics: async () => [{ topic: 'a/b', text: 'An existing topic with a nested name.' }],
  });
  const checked = await agent(kit, 20).check(question());

  const error = 'Error: The path /memories/missing does not exist. Please provide a valid path.';
  for (const turn of [1, 2]) {
    if (mode === 'native') {
      expect(asked[turn].results).toEqual([{ id: String(turn), text: error, isError: true }]);
    } else {
      expect(asked[turn].results).toBeUndefined();
      expect(asked[turn].prompt).toContain(error);
    }
  }
  expect(checked.trail.map(({ q }) => q)).toEqual(queries);
  expect(asked).toHaveLength(20);
  expect(asked.at(-1)?.prompt).toContain('This is turn 20 of at most 20.');
  expect(checked.outcome).toBe('answered');
  expect(checked.memory).toBeUndefined();
  expect(checked.memoryNotes).toEqual([expect.stringContaining('"a/b"')]);
});

it.each(['memory', ' MEMORY '])('returns CHECK batch edits made with tool %j in the completed round', async (tool) => {
  const reference = `doc_${'f'.repeat(24)}`;
  const previous = `${text} Earlier evidence: ${reference}.`;
  const current = `${updated} Earlier evidence: ${reference}.`;
  const storage = [{ topic: 'facility', text: previous }, { topic: 'a/b', text: 'Previous research' }];
  const replace = { ...edit, tool, old_str: previous, new_str: current };
  const { ai, repo } = setup(() => ({}), { d1: [FA] }, {
    checklist: () => lockupChecklist,
    agent: (call, turn) => turn === 1 ? view : turn === 2 ? read : turn === 3 ? replace : {
      items: recordsIn(call.prompt).map(({ tag }) => ({ id: tag, result: 'gap', need: item.need })),
    },
  });
  val(await repo.transaction({
    writes: [{ kind: 'deal', id: 'd1', data: { id: 'd1', name: 'Example deal', memory: storage }, expectedRev: null }],
    index: { dealId: '_', add: [{ kind: 'deal', id: 'd1' }] },
  }));

  const summary = val(await ai.checkAll({ dealId: 'd1', deep: true }));

  expect(summary).toMatchObject({
    itemsInRound: 1, unchecked: { items: 0 },
    memory: [{ topic: 'facility', text: current }],
    memoryNotes: [expect.stringContaining('"a/b"')],
  });
  expect(val(await repo.get('deal', 'd1'))?.envelope.data).toMatchObject({ memory: storage });
});
