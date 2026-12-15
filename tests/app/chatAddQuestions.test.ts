// @vitest-environment node
// Pasted questions added in a deal's conversation: the answer carries the texts the model took, and the app adds them
// once, after a good answer. A failed answer, a conversation that is gone, or any other kind of conversation adds none.
import { Ask } from '../../src/app/actions/ask';
import { queueConversation } from '../../src/app/conversationIntake';
import { ask } from './conversationFixtures';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { expect, it, vi } from 'vitest';
import { MemoryLocal } from '../adapters/local';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { CreateDeal } from '../../src/app/commands/deals';
import { convKey, type Scope } from '../../src/app/conversations';
import { dealQuestions } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { fail, ok, resultValue } from '../../src/domain/result';
import { disk, memRepo } from '../adapters/memRepo';

const at = new Date(2026, 10, 25, 0, 10).toISOString();
const clock = { now: () => at };
let seq = 0;
const ids = { next: (kind: string) => `${kind}_${String(++seq).padStart(26, '0')}` };
const pasted = portfolioQuestions().slice(0, 2000);

type Answer = Parameters<Store['services']['ai']['answer']>[0];
async function start(answer: (input: Answer) => Promise<ReturnType<typeof ok> | ReturnType<typeof fail>>) {
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clock.now, disk());
  const asked = vi.fn(answer);
  const store = new Store({
    repo, ai: { ...mockAi(opts, repo), answer: asked as never }, docs: mockDocuments(opts),
    fs: {},
    sheets: csvCodec, session: mockSession(opts), local: new MemoryLocal(), clock, ids,
  });
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Southridge', folders: [] });
  const dealId = Object.keys(store.get().deals)[0];
  await store.loadDeal(dealId, { gaps: false });
  return { store, dealId, asked };
}
const said = (text: string, questions?: string[]) => ok({ text, sources: [], ...(questions ? { questions } : {}) });

it('adds the questions the answer carries once it is done, as one import', async () => {
  const { store, dealId, asked } = await start(async () => said('Added 2000 questions.', pasted));
  await ask(store, { kind: 'deal', dealId }, pasted.join('\n'));
  expect(asked).toHaveBeenCalledTimes(1);
  expect(dealQuestions(store.get(), dealId).map((q) => q.text).sort()).toEqual([...pasted].sort());
  expect(Object.values(store.get().ops).filter((op) => op.command === 'ImportQuestions')).toHaveLength(1);
});

it('adds nothing when the answer fails', async () => {
  const { store, dealId } = await start(async () => fail({ kind: 'failed', message: 'The service did not answer' }));
  await ask(store, { kind: 'deal', dealId }, pasted.join('\n'));
  expect(dealQuestions(store.get(), dealId)).toHaveLength(0);
});

it('adds nothing outside a deal\'s own conversation, whatever an answer carries', async () => {
  const { store, dealId } = await start(async () => said('Ok.', pasted));
  await ask(store, { kind: 'all' }, 'Hello');
  await ask(store, { kind: 'finding', dealId, findingId: 'f_1' }, 'Hello');
  await ask(store, { kind: 'question', dealId, questionId: 'q_1' }, 'Hello');
  expect(dealQuestions(store.get(), dealId)).toHaveLength(0);
});

it('adds nothing when the conversation is gone by the time the answer comes', async () => {
  const scope: Scope = { kind: 'deal', dealId: '' };
  const { store, dealId } = await start(async () => {
    store.setThread(convKey(scope), []);
    return said('Added.', pasted);
  });
  scope.dealId = dealId;
  await ask(store, scope, pasted.join('\n'));
  expect(dealQuestions(store.get(), dealId)).toHaveLength(0);
});

it('sends a request the host can receive across its process boundary', async () => {
  const { store, dealId, asked } = await start(async () => said('Ok.'));
  const scope = { kind: 'deal' as const, dealId };
  const text = 'What is open?';
  const attachments = [{ doc: 'Signed approval.pdf', docId: 'doc_approval' }];
  const model = 'thorough';
  const queued = resultValue(await queueConversation(store, { scope, text, attachments, model }, true));
  resultValue(await queued.done);
  expect(asked).toHaveBeenCalledTimes(1);
  const payload = Ask.input.parse(JSON.parse(JSON.stringify(asked.mock.calls[0][0])));
  expect(payload).toStrictEqual({
    dealId, message: text, attachments, model, history: [], asked: expect.any(String),
    conversation: convKey(scope), runId: queued.receipt.messageId,
  });
});

it('adds nothing when the signed-in person changes while the answer is being saved', async () => {
  const { store, dealId } = await start(async () => said('Added 2000 questions.', pasted));
  const save = store.setThread.bind(store);
  vi.spyOn(store, 'setThread').mockImplementation(async (...args) => {
    const saved = await save(...args);
    Object.assign(store, { state: { ...store.get(), user: { name: 'Someone Else', initials: 'SE' } } });
    return saved;
  });
  await ask(store, { kind: 'deal', dealId }, pasted.join('\n'));
  expect(dealQuestions(store.get(), dealId)).toHaveLength(0);
});
