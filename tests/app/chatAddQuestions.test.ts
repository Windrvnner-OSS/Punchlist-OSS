// @vitest-environment node
// Pasted questions added in a deal's conversation: the answer carries the texts the model took, and the app adds them
// once, after a good answer. A failed answer, a conversation that is gone, or any other kind of conversation adds none.
import { ask } from './conversationFixtures';
import { expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { mockAi, mockDocuments, mockSession } from '../../src/adapters/mocks';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { CreateDeal } from '../../src/app/commands/deals';
import { convKey, type Scope } from '../../src/app/conversations';
import { dealQuestions } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { fail, ok } from '../../src/domain/result';
import { disk, memRepo } from '../adapters/memRepo';

const at = new Date(2026, 10, 25, 0, 10).toISOString();
const clock = { now: () => at };
let seq = 0;
const ids = { next: (kind: string) => `${kind}_${String(++seq).padStart(26, '0')}` };
const pasted = Array.from({ length: 250 }, (_, k) => `Please confirm item ${k} of the lock-up schedule.`);

type Answer = Parameters<Store['services']['ai']['answer']>[0];
async function start(answer: (input: Answer) => Promise<ReturnType<typeof ok> | ReturnType<typeof fail>>) {
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clock.now, disk());
  const asked = vi.fn(answer);
  const store = new Store({
    repo, ai: { ...mockAi(opts, repo), answer: asked as never }, docs: mockDocuments(opts),
    fs: { pickFolders: null, pathFor: null },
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
  const { store, dealId, asked } = await start(async () => said('Added 250 questions.', pasted));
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

it('sends a request the desktop window can pass across its process boundary', async () => {
  const { store, dealId, asked } = await start(async () => said('Ok.'));
  await ask(store, { kind: 'deal', dealId }, 'What is open?');
  expect(() => structuredClone(asked.mock.calls[0][0])).not.toThrow();
});

it('adds nothing when the signed-in person changes while the answer is being saved', async () => {
  const { store, dealId } = await start(async () => said('Added 250 questions.', pasted));
  const save = store.setThread.bind(store);
  vi.spyOn(store, 'setThread').mockImplementation(async (...args) => {
    const saved = await save(...args);
    Object.assign(store, { state: { ...store.get(), user: { name: 'Someone Else', initials: 'SE' } } });
    return saved;
  });
  await ask(store, { kind: 'deal', dealId }, pasted.join('\n'));
  expect(dealQuestions(store.get(), dealId)).toHaveLength(0);
});
