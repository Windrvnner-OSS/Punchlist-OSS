// @vitest-environment node
/**
 * A turn of the check agent and the chat agent may carry several tool calls (agentCalls.ts): every call runs, each
 * call id of a native turn gets its own result in call order, and a reply-text list is run as calls.
 */
import { describe, expect, it } from 'vitest';
import { chatAgent } from '../../src/backend/agent';
import type { AgentKit, TalkAsk } from '../../src/backend/agentKit';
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
    return { conversation: 'talk-1', tokens: 1_000, reply: replies[turn], ...(calls[turn] ? { calls: calls[turn] } : {}) };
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
    const { kit, asked } = nativeKit([turn, DONE], [['c1', 'c2', 'c3']], { questions: async () => ROWS, words: () => new Set(['lock']), dealName: async () => 'Deal' } as never);
    await chatAgent(kit).answer(CHAT);
    const results = asked[1].results ?? [];
    expect(results.map(({ id }) => id)).toEqual(['c1', 'c2', 'c3']);
    expect(results[0].text).toContain('lock-up');
    expect(results[1].text).toContain('fees');
    expect(results[2].text).toContain('permit');
    for (const { text } of results) expect(text).not.toContain('Not run');
  });
});
