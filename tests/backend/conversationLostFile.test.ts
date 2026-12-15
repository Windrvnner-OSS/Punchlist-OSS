// @vitest-environment node
// #411: a kept conversation the service refuses for a file it lost is ended as `gone`, and the chat carries on in a
// new conversation with the question's transcript instead of showing the failure.
import { describe, expect, it } from 'vitest';
import { chatAgent } from '../../src/backend/agent';
import type { AgentKit, TalkAsk } from '../../src/backend/agentKit';
import { expectOk } from '../expectOk';
import { kitWith } from './agentCheckToolsKit';

const DONE = { text: [[{ sentence: 'Done.', absent: true }]], sources: [] };
const QUESTION = {
  deals: ['d1'], withDeal: false, model: 'standard', message: 'What is open?', about: '', history: '', must: {},
};

describe('a kept conversation that lost a file', () => {
  it('is carried on in a new conversation', async () => {
    const asked: TalkAsk[] = [];
    const released: string[] = [];
    let lost = false;
    const extra = {
      talk: async (request: TalkAsk) => {
        asked.push(request);
        if (request.conversation && !lost) {
          lost = true;
          throw Object.assign(new Error('A file the conversation held was lost'), { code: 'gone' });
        }
        return { conversation: `talk-${asked.length}`, tokens: 1_000, reply: DONE };
      },
      release: (id: string) => { released.push(id); },
    };
    const chat = chatAgent(kitWith(() => null, extra).kit as AgentKit, { compactAt: 40_000 });
    const first = await chat.answer(QUESTION);
    if (!first.ok) throw new Error('the first answer failed');
    const next = await chat.answer({ ...QUESTION, message: 'And the lease?', thread: first.value.thread });
    expectOk(next);
    expect(asked[1]).toHaveProperty('conversation');                    // the continuation was refused as gone
    expect(asked[2]).not.toHaveProperty('conversation');                // and asked again as a new conversation
    expect(released).toContain('talk-1');
    const again = JSON.stringify(asked[2]);                             // the new conversation asks the question
    expect(again).toContain('And the lease?');
  });
});
