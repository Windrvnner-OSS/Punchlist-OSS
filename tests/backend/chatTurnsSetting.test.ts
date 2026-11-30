// @vitest-environment node
// Editing the control file's `limits.chatTurns` changes how many turns an agent works before it must stop, when the
// caller gives no number of its own (the chat agent's search for earlier responses is the one run here).
import { expect, it, vi } from 'vitest';
import { setup, doc, val, deal, qid } from './reviewKit';

const setting = vi.hoisted(() => ({ chatTurns: 25 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get chatTurns() { return setting.chatTurns; } };
  return { ...actual, control: { ...actual.control, limits } };
});

const FA = doc(1, 'Credit Agreement.pdf', { summary: 'Senior credit agreement.', keywords: ['lock-up'] });

it.each([2, 4, 7])('stops a search that never ends after %i turns', async (turns) => {
  setting.chatTurns = turns;
  const s = setup((c) => (c.prompt.includes('Draft a response to this question') ? { status: 'none' } : {}),
    { d1: [FA] }, { earlier: (_c, n) => ({ tool: 'search', what: 'qa', query: `lock-up ${n}` }) });
  await deal(s.repo);
  const data = { id: qid(1), dealId: 'd1', askedBy: 'Lender B', n: 1, text: 'Which lock-up ratio applies?',
    response: 'Response 1.', status: 'answered' };
  val(await s.repo.transaction({ writes: [{ kind: 'question', id: qid(1), data, expectedRev: null }],
    index: { dealId: 'd1', add: [{ kind: 'question', id: qid(1) }] } }));
  const r = await s.ai.draft({ dealId: 'd1', questionId: 'q_new', questionText: 'Please confirm the lock-up ratio.' });
  expect(r.ok).toBe(false);
  expect(s.earlierCalls.length).toBe(turns);
});
