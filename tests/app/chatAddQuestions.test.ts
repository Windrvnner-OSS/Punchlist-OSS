// @vitest-environment node
// Pasted questions added in a deal's conversation: the app gives the model's tool a check built from what the person
// wrote, and adds what it took, once, after a good answer; a failed answer adds nothing; other conversations get no tool.
import { expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { mockAi, mockDocuments, mockSession } from '../../src/adapters/mocks';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { CreateDeal } from '../../src/app/commands/deals';
import { COMMANDS } from '../../src/app/commands/all';
import { registry } from '../../src/app/commands/undo';
import { ask, convKey, type Scope } from '../../src/app/conversations';
import { dealQuestions } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { fail, ok } from '../../src/domain/result';
import { disk, memRepo } from '../adapters/memRepo';

for (const command of COMMANDS) registry.set(command.name, command);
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
    fs: { pickFolders: null, pathFor: null, save: async () => ok('saved' as const) },
    sheets: csvCodec, session: mockSession(opts), local: new MemoryLocal(), clock, ids,
  }, COMMANDS);
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Southridge', folders: [] });
  const dealId = Object.keys(store.get().deals)[0];
  await store.loadDeal(dealId, { gaps: false });
  return { store, dealId, asked };
}
const said = (text: string) => ok({ text, sources: [] });

it('adds the questions the model took from the paste once the answer is done, as one import', async () => {
  const { store, dealId, asked } = await start(async (input) => {
    input.addQuestions!({ questions: pasted.slice(0, 125) });
    expect(dealQuestions(store.get(), dealId)).toHaveLength(0);
    input.addQuestions!({ questions: pasted.slice(125) });
    return said('Added 250 questions.');
  });
  const scope: Scope = { kind: 'deal', dealId };
  await ask(store, scope, pasted.join('\n'));
  expect(asked).toHaveBeenCalledTimes(1);
  expect(dealQuestions(store.get(), dealId).map((q) => q.text).sort()).toEqual([...pasted].sort());
  expect(Object.values(store.get().ops).filter((op) => op.command === 'ImportQuestions')).toHaveLength(1);
});

it('takes a text from an earlier message of the person too', async () => {
  const { store, dealId } = await start(async (input) => {
    input.addQuestions!({ questions: input.message === 'Add those.' ? pasted.slice(0, 3) : [] });
    return said('Done.');
  });
  const scope: Scope = { kind: 'deal', dealId };
  await ask(store, scope, pasted.slice(0, 3).join('\n'));
  await ask(store, scope, 'Add those.');
  expect(dealQuestions(store.get(), dealId)).toHaveLength(3);
});

it('adds nothing when the answer fails', async () => {
  const { store, dealId } = await start(async (input) => {
    input.addQuestions!({ questions: pasted });
    return fail({ kind: 'failed', message: 'The service did not answer' });
  });
  await ask(store, { kind: 'deal', dealId }, pasted.join('\n'));
  expect(dealQuestions(store.get(), dealId)).toHaveLength(0);
});

it('gives the model no tool outside a deal\'s own conversation', async () => {
  const seen: unknown[] = [];
  const { store, dealId } = await start(async (input) => { seen.push(input.addQuestions); return said('Ok.'); });
  await ask(store, { kind: 'all' }, 'Hello');
  await ask(store, { kind: 'finding', dealId, findingId: 'f_1' }, 'Hello');
  await ask(store, { kind: 'question', dealId, questionId: 'q_1' }, 'Hello');
  expect(seen).toEqual([undefined, undefined, undefined]);
});

it('adds nothing when the conversation is gone by the time the answer comes', async () => {
  const scope: Scope = { kind: 'deal', dealId: '' };
  const { store, dealId } = await start(async (input) => {
    input.addQuestions!({ questions: pasted });
    store.setThread(convKey(scope), []);
    return said('Added.');
  });
  scope.dealId = dealId;
  await ask(store, scope, pasted.join('\n'));
  expect(dealQuestions(store.get(), dealId)).toHaveLength(0);
});
