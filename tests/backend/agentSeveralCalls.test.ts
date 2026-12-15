// @vitest-environment node
/**
 * A turn of the check agent and the chat agent may carry several tool calls (agentCalls.ts): every call runs, each
 * call id of a native turn gets its own result in call order, and a reply-text list is run as calls.
 */
import { describe, expect, it } from 'vitest';
import { expectOk } from '../expectOk';
import { chatAgent, replyShape } from '../../src/backend/agent';
import type { AgentKit, Ask, TalkAsk } from '../../src/backend/agentKit';
import { CHECK_NATIVE, CHECK_SHAPE, inlineCheckTools } from '../../src/backend/agentCheckTools';
import { DOCUMENT_JSON_RULE } from '../../src/backend/agentPrompts';
import { FAILED_TWICE } from '../../src/backend/agentFailures';
import { inlineTools, nativeTools } from '../../src/backend/agentPrompts';
import { ITEM, RECORDS, agent, answerOf, find, folder, kitWith, question } from './agentCheckToolsKit';

type Reply = Record<string, unknown>;
const read = { tool: 'read', docs: [RECORDS[0].rel] };
const CHAT = {
  deals: ['d1'], withDeal: false, model: 'standard', message: 'What is open?', about: '', history: '', must: {},
};
const DONE = { text: [[{ sentence: 'Done.', absent: true }]], sources: [] };
const ROWS = ['lock-up', 'fees', 'permit'].map((word, k) => ({
  id: `q_${String(k).padStart(24, '0')}`, dealId: 'd1', n: k, text: `Please confirm the ${word} terms.`,
  response: `Response about ${word}.`, status: 'answered',
}));
const qa = (query: string) => ({ tool: 'search', what: 'qa', query });

/** a service that keeps a conversation and answers each turn with the next reply, its calls named `c1`, `c2`, ... */
function nativeKit(replies: Reply[], calls: string[][], extra: Partial<AgentKit> = {}) {
  const asked: TalkAsk[] = [];
  const talk = async (request: TalkAsk) => {
    asked.push(request);
    const turn = asked.length - 1;
    const ids = calls[turn] ? { calls: calls[turn] } : {};
    return { conversation: 'talk-1', tokens: 1_000, reply: replies[turn], ...ids };
  };
  const made = kitWith(() => null, { talk, toolMode: () => 'native', ...extra });
  return { kit: made.kit, asked };
}

describe('a native turn of several calls', () => {
  it('check: each call id gets its own result, in call order, and none says Not run', async () => {
    const turn = { tool: [find('credit'), folder('Finance'), read] };
    const { kit, asked } = nativeKit([turn, answerOf({ id: ITEM, result: 'gap' })], [['c1', 'c2', 'c3']]);
    await agent(kit).check(question());
    const results = asked[1].results ?? [];
    expect(results.map(({ id }) => id)).toEqual(['c1', 'c2', 'c3']);
    expect(results[0].text).toContain('Credit Agreement');
    expect(results[1].text).toContain('Facilities');
    expect(results[2].text).not.toBe(results[0].text);
    for (const { text } of results) expect(text).not.toContain('Not run');
  });

  it('chat: each call id gets its own result, in call order, and none says Not run', async () => {
    const turn = { tool: [qa('lock-up'), qa('fees'), qa('permit')] };
    const extra = { questions: async () => ROWS, words: () => new Set(['lock']), dealName: async () => 'Deal' };
    const { kit, asked } = nativeKit([turn, DONE], [['c1', 'c2', 'c3']], extra as never);
    await chatAgent(kit).answer(CHAT);
    const results = asked[1].results ?? [];
    expect(results.map(({ id }) => id)).toEqual(['c1', 'c2', 'c3']);
    expect(results[0].text).toContain('lock-up');
    expect(results[1].text).toContain('fees');
    expect(results[2].text).toContain('permit');
    for (const { text } of results) expect(text).not.toContain('Not run');
  });
});

describe('a tool that threw is told to the service as failed', () => {
  it('flags the failed call\'s result and no other', async () => {
    let reads = 0;
    const extra = {
      questions: async () => {
        if (!reads++) throw new Error('said 500: internal');
        return ROWS;
      },
      words: () => new Set(['lock']),
      dealName: async () => 'Deal',
    };
    const turn = { tool: [qa('lock-up'), qa('fees')] };
    const { kit, asked } = nativeKit([turn, DONE], [['c1', 'c2']], extra as never);
    await chatAgent(kit).answer(CHAT);
    const results = asked[1].results ?? [];
    expect(results[0].text).toContain('said 500: internal');
    expect(results.map(({ failed }) => failed ?? false)).toEqual([true, false]);
  });
});

describe('the same declined call twice in one turn (8.T5)', () => {
  it('puts the failed-twice text on the second and makes the next turn the last', async () => {
    const missing = { tool: 'read', docs: ['Missing.pdf'] };
    const turn = { tool: [missing, missing] };
    const { kit, asked } = nativeKit([turn, answerOf({ id: ITEM, result: 'gap' })], [['c1', 'c2']]);
    await agent(kit).check(question());
    const results = asked[1].results ?? [];
    expect(results[0].text).not.toContain(FAILED_TWICE);
    expect(results[1].text.endsWith(`\n${FAILED_TWICE}`)).toBe(true);
    expect(asked[1].prompt).toContain(`${FAILED_TWICE} It is your last`);
  });
});

describe('a kept conversation whose last turn had several call ids (8.T12)', () => {
  it('carries every id in its thread, and the next question answers each', async () => {
    const extra = { questions: async () => ROWS, words: () => new Set(['lock']), dealName: async () => 'Deal' };
    const first = nativeKit([DONE], [['c1', 'c2']], extra as never);
    const answered = await chatAgent(first.kit).answer(CHAT);
    expectOk(answered);
    expect(answered.value.thread?.calls).toEqual(['c1', 'c2']);
    const next = nativeKit([DONE], [['c3']], extra as never);
    await chatAgent(next.kit).answer({ ...CHAT, history: 'earlier', thread: answered.value.thread });
    const shown = 'The answer was shown to the person.';
    expect(next.asked[0].results).toEqual([{ id: 'c1', text: shown }, { id: 'c2', text: shown }]);
  });
});

describe('a reply with badly shaped calls is re-asked with its reason (8.T3)', () => {
  const SEVERAL = 'Send several tool calls as one JSON list: [{"tool": …}, {"tool": …}].';
  const NOT_A_CALL = 'Call 2 of your list is not a tool call: give each call as {"tool": …, …}.';
  const EMPTY = 'Your list holds no tool call. Call a tool or answer.';
  const two = '{"tool": "find", "query": "a"}{"tool": "find", "query": "b"}';
  const shapes: [string, string, Reply][] = [
    ['two objects', two, { tool: 'find', query: 'a' }],
    ['a non-object member', '[{"tool": "find"}, "read"]', { tool: [{ tool: 'find' }, 'read'] }],
    ['an empty list', '[]', { tool: [] }],
  ];
  const reasons = [SEVERAL, NOT_A_CALL, EMPTY];

  async function hooks(): Promise<{ check: Ask['unusable']; chat: Ask['unusable'] }> {
    const asked: Ask[] = [];
    const { kit } = kitWith((turn) => {
      return turn === 1 ? answerOf({ id: ITEM, result: 'gap' }) : DONE;
    });
    const spying = { ...kit, askJson: async (ask: Ask) => (asked.push(ask), kit.askJson(ask, [], '')) } as AgentKit;
    await agent(spying).check(question());
    await chatAgent(spying).answer(CHAT);
    return { check: asked[0].unusable, chat: asked[1].unusable };
  }

  it.each(shapes.map((shape, at) => [...shape, reasons[at]]))('both loops name %s', async (_name, text, reply, why) => {
    const { check, chat } = await hooks();
    expect(await check!(text as string, reply as Reply)).toBe(why);
    expect(await chat!(text as string, reply as Reply)).toBe(why);
  });

  it('lets a list of calls and a single call through', async () => {
    const { check, chat } = await hooks();
    const list = '[{"tool": "find", "query": "a"}, {"tool": "read", "docs": []}]';
    const reply = { tool: [{ tool: 'find', query: 'a' }, { tool: 'read', docs: [] }] };
    for (const hook of [check, chat]) {
      expect(await hook!(list, reply)).toBe(false);
      expect(await hook!('{"tool": "find", "query": "a"}', { tool: 'find', query: 'a' })).toBe(false);
    }
  });
});

describe('the system prompt does not ask for one JSON object beside a list of calls', () => {
  const rules = { rules: DOCUMENT_JSON_RULE };
  const ONE_OBJECT = 'Reply with one JSON object and nothing else.';

  it.each(['check', 'chat'])('%s, in the reply text', async (loop) => {
    const systems: string[] = [];
    const { kit } = kitWith(() => (loop === 'check' ? answerOf({ id: ITEM, result: 'gap' }) : DONE), rules);
    const spying = { ...kit, askJson: async (ask: Ask) => (systems.push(ask.system ?? ''), kit.askJson(ask, [], '')) };
    if (loop === 'check') await agent(spying as AgentKit).check(question());
    else await chatAgent(spying as AgentKit).answer(CHAT);
    expect(systems[0]).toContain('Answer only from the documents you are given.');
    expect(systems[0]).toContain('or a list of');
    expect(systems[0]).not.toContain(ONE_OBJECT);
  });

  it.each(['check', 'chat'])('%s, with native calls', async (loop) => {
    const { kit, asked } = nativeKit([loop === 'check' ? answerOf({ id: ITEM, result: 'gap' }) : DONE], [[]], rules);
    if (loop === 'check') await agent(kit).check(question());
    else await chatAgent(kit).answer(CHAT);
    expect(asked[0].system).toContain('Answer only from the documents you are given.');
    expect(asked[0].system).not.toContain(ONE_OBJECT);
  });
});

describe('the prompts and shapes allow several calls a turn', () => {
  it('both inline prompts offer a list of calls and the answer on its own', () => {
    for (const text of [inlineCheckTools(8), inlineTools(8)]) {
      expect(text).toContain('Each turn, reply with JSON and nothing else: one of these objects, or a list of');
      expect(text).toContain('which all run together. Send the answer on its own.');
      expect(text).toContain('Give notes once a turn, on any call.');
    }
  });

  it('both native prompts say calls in one turn run together', () => {
    const adding = nativeTools(true);
    const names = 'search, read, folder, brief, add_questions or answer.';
    expect(adding).toContain(`Each turn, call one or more tools: ${names}`);
    expect(CHECK_NATIVE).toContain('Each turn, call one or more tools: open_folder, find, read or answer.');
    for (const text of [adding, CHECK_NATIVE]) {
      expect(text).toContain('Calls in one turn run together. Call answer on its own, once you have what you need.');
    }
  });

  it('the reply shapes name a list of calls', () => {
    expect(CHECK_SHAPE).toMatch(/^\{"tool": …\}, a list \[\{"tool": …\}, …\] or \{"items"/);
    expect(replyShape(false)).toMatch(/^\{"tool": …\}, a list \[\{"tool": …\}, …\] or \{"text"/);
  });
});
