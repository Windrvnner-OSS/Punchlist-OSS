import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// The questions the chat model took from a paste are added as one import with one Undo, to a log that already holds
// 2,000+ questions.
import { expect, it, vi } from 'vitest';
import { nestedCause, nestedFailure } from '../fixtures/nestedFailure';
import { fail } from '../../src/domain/result';
import { recoveryApp } from './recoveryKit';
import { MemoryLocal } from '../adapters/local';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { CreateDeal } from '../../src/app/commands/deals';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { addPasted, addTaken } from '../../src/app/pastedQuestions';
import { dealQuestions } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { dealList } from '../backend/dealList';
import { disk, memRepo } from '../adapters/memRepo';

vi.setConfig(processDeadlines('testTimeout'));

const at = new Date(2026, 10, 25, 0, 10).toISOString();
const clock = { now: () => at };
let seq = 0;
const ids = { next: (kind: string) => `${kind}_${String(++seq).padStart(26, '0')}` };
const { items } = dealList();
const pasted = items.slice(0, 250);
const existing = items.slice(250);
const row = (text: string, k: number) => ({
  n: k + 1, text, askedBy: 'Counterparty', received: '', workstream: '', priority: '' as const, response: '',
  respondedBy: '', responded: '', status: '' as const,
});

async function start() {
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clock.now, disk());
  const store = new Store({
    repo, ai: mockAi(opts, repo), docs: mockDocuments(opts),
    fs: {},
    sheets: csvCodec, session: mockSession(opts), local: new MemoryLocal(), clock, ids,
  });
  await store.boot();
  await store.dispatch(CreateDeal, { name: 'Southridge', folders: [] });
  const dealId = Object.keys(store.get().deals)[0];
  await store.dispatch(ImportQuestions, { dealId, rows: existing.map(row) });
  await store.loadDeal(dealId, { gaps: false });
  return { store, dealId };
}
const texts = (store: Store, dealId: string) => dealQuestions(store.get(), dealId).filter((q) => q.askedBy === '');

it('adds 250 pasted questions to a log of 2,150 as one import with one Undo, text unchanged', async () => {
  const { store, dealId } = await start();
  const done = await addPasted(store, dealId, pasted, 'run-1');
  expect(done.ok).toBe(true);
  expect(texts(store, dealId).sort((a, b) => a.n - b.n).map((q) => q.text)).toEqual(pasted);
  expect(dealQuestions(store.get(), dealId)).toHaveLength(items.length);
  const imports = Object.values(store.get().ops).filter((op) => op.command === 'ImportQuestions');
  expect(imports).toHaveLength(2);                                             // the log's own, and this paste
  expect((await store.undo((done as { value: { opId: string } }).value.opId)).ok).toBe(true);
  expect(dealQuestions(store.get(), dealId)).toHaveLength(existing.length);
});

it('keeps two identical pasted questions as two', async () => {
  const { store, dealId } = await start();
  const twice = 'Please provide the executed PPA.';
  await addPasted(store, dealId, [twice, twice, 'And the EPC contract.'], 'run-2');
  expect(texts(store, dealId).map((q) => q.text).sort()).toEqual([twice, twice, 'And the EPC contract.'].sort());
});

it('adds nothing a second time when the same paste is added again', async () => {
  const { store, dealId } = await start();
  await addPasted(store, dealId, pasted, 'run-3');
  await addPasted(store, dealId, pasted, 'run-4');
  expect(dealQuestions(store.get(), dealId)).toHaveLength(items.length);
});

it('adds nothing for nothing taken', async () => {
  const { store, dealId } = await start();
  expect((await addPasted(store, dealId, [], 'run-5')).ok).toBe(true);
  expect(dealQuestions(store.get(), dealId)).toHaveLength(existing.length);
});

it('shows the nested cause for an invalid pasted-question import', async () => {
  const { store, repo } = recoveryApp();
  const message = 'Could not import pasted questions';
  try {
    vi.spyOn(store, 'dispatch').mockResolvedValue(fail({ kind: 'invalid', message, cause: nestedCause }));
    await addTaken(store, 'deal', ['When does the lease expire?'], 'answer');
    expect(store.get().ui.toasts.at(-1)?.text).toBe(`${message} (${nestedCause})`);
  } finally {
    await repo.close();
  }
});

it('shows the nested cause when the pasted-question import throws', async () => {
  const { store, repo } = recoveryApp();
  try {
    vi.spyOn(store, 'dispatch').mockRejectedValue(nestedFailure());
    await addTaken(store, 'deal', ['When does the lease expire?'], 'answer');
    expect(store.get().ui.toasts.at(-1)?.text).toBe(nestedCause);
  } finally {
    await repo.close();
  }
});
