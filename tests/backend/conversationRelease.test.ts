// @vitest-environment node
// #2275: a kept conversation lives only while it is in use. The model service is told to drop it when the chat starts
// a new one, when a check batch ends, and when a chat answer fails without handing the conversation on.
import { describe, expect, it } from 'vitest';
import { chatAgent } from '../../src/backend/agent';
import type { AgentKit, TalkAsk } from '../../src/backend/agentKit';
import { ITEM, ITEM_2, agent, answerOf, kitWith, question } from './agentCheckToolsKit';

const DONE = { text: [[{ sentence: 'Done.', absent: true }]], sources: [] };
const CHECKED = answerOf(
  { id: ITEM, result: 'ok', text: [[{ sentence: 'Fine.', absent: true }]], sources: [] },
  { id: ITEM_2, result: 'ok', text: [[{ sentence: 'Fine.', absent: true }]], sources: [] },
);

/** a kit whose model service keeps a conversation named `talk-N` and records what it is told to release */
function talkingKit(reply: (turn: number) => Record<string, unknown>, tokens = 1_000) {
  const released: string[] = [];
  const asked: TalkAsk[] = [];
  const extra = {
    talk: async (request: TalkAsk) => {
      asked.push(request);
      return { conversation: request.conversation ?? `talk-${asked.length}`, tokens, reply: reply(asked.length) };
    },
    release: (id: string) => { released.push(id); },
  };
  return { kit: kitWith(() => null, extra).kit as AgentKit, released, asked };
}

const QUESTION = { deals: ['d1'], withDeal: false, model: 'standard', message: 'What is open?', about: '', history: '', must: {} };

describe('a kept conversation is released when it is no longer used', () => {
  it('a check batch releases its conversation when the batch ends', async () => {
    const { kit, released } = talkingKit(() => CHECKED);
    await agent(kit).check(question());
    expect(released).toEqual(['talk-1']);
  });

  it('a chat answer hands its conversation on, and releases the old one once the next answer starts a new one', async () => {
    const { kit, released, asked } = talkingKit(() => DONE, 50_000);
    const chat = chatAgent(kit, { compactAt: 40_000 });
    const first = await chat.answer(QUESTION);
    expect(first).toMatchObject({ ok: true, value: { thread: { id: 'talk-1' } } });
    expect(released).toEqual([]);
    if (!first.ok) return;
    await chat.answer({ ...QUESTION, thread: first.value.thread });
    expect(asked[1]).not.toHaveProperty('conversation');
    expect(released).toEqual(['talk-1']);
  });

  it('a chat answer that fails after its conversation began releases it', async () => {
    const kitAndLog = talkingKit((turn) => (turn === 1 ? { tool: 'search', what: 'qa', query: 'x' } : DONE));
    const failing = {
      ...kitAndLog.kit,
      talk: async (request: TalkAsk, keys: string[], shape: string) => {
        if (kitAndLog.asked.length >= 1) throw new Error('the service is down');
        return kitAndLog.kit.talk!(request, keys, shape);
      },
    } as AgentKit;
    await chatAgent(failing).answer(QUESTION).catch((error) => error);
    expect(kitAndLog.released).toEqual(['talk-1']);
  });

  it('a service with no release works as before', async () => {
    const { kit } = talkingKit(() => CHECKED);
    delete (kit as Partial<AgentKit>).release;
    await expect(agent(kit).check(question())).resolves.toBeTruthy();
  });
});
