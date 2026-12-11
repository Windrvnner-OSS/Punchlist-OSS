// A deal as a large data room has it, for the Node tests of the actions: the app's own paths create it (#1625).
import { expectOk } from '../expectOk';
import { expect } from 'vitest';
import { MemoryLocal } from '../adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockFirstPass, mockSession, type MockOptions } from '../adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateFinding } from '../../src/app/commands/findings';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { dealQuestions } from '../../src/app/state';
import { Store } from '../../src/app/store';
import type { Failure } from '../../src/domain/result';
import type { DocumentService, FileSystem, SpreadsheetCodec } from '../../src/ports';
import { memRepo } from '../adapters/memRepo';
import { scaleQuestionText } from '../fixtures/qaScale';

let tick = 0;
const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 16, 0, 0, tick++)).toISOString() };
let seq = 0;
export const ids = { next: (prefix: string) => `${prefix}_01HXXXXXXXXXXXXXXXXV${String(seq++).padStart(6, '0')}` };
export const FINDINGS = 150;
export const QUESTIONS = 2000;

type Overrides = {
  repo?: ReturnType<typeof memRepo>;
  ai?: Record<string, unknown>;
  docs?: Partial<DocumentService>;
  fs?: Partial<FileSystem>;
  document?: SpreadsheetCodec['document'];
  read?: SpreadsheetCodec['read'];
  /** the host's stop: aborted when the host stops (#2009) */
  stopping?: AbortSignal;
};

/**
 * A Store over the mock services, with `overrides` laid over the model service, the files and the Word maker; a given
 * `repo` starts a new Store on the same records.
 */
export function make(overrides: Overrides = {}) {
  const opts: MockOptions = { latency: [0, 0] };
  const repo = overrides.repo ?? memRepo(clock.now);
  const fs: FileSystem = {


    ...overrides.fs,
  };
  const store = new Store({
    repo,
    ai: { ...mockAi(opts, repo), ...overrides.ai } as any,
    docs: { ...mockDocuments(opts), ...overrides.docs },
    fs,
    sheets: {
      ...csvCodec,
      ...(overrides.document ? { document: overrides.document } : {}),
      ...(overrides.read ? { read: overrides.read } : {}),
    },
    session: mockSession(opts),
    local: new MemoryLocal(),
    clock,
    ids,
  }, undefined, { stopping: overrides.stopping });
  return { store, repo, opts };
}

/** The rows of a Q&A log with `QUESTIONS` distinct questions. */
const questionRows = () => Array.from({ length: QUESTIONS }, (_, index) => ({
  n: index + 1,
  text: scaleQuestionText(index),
  askedBy: 'Counsel',
  received: '2026-11-01',
  workstream: 'Financing',
  priority: 'High',
  response: '',
  respondedBy: '',
  responded: '',
  status: '',
} as const));

/**
 * A deal that has had its first pass (which brings its checklist) and then carries `FINDINGS` more open findings and
 * `QUESTIONS` imported questions, as a large data room does.
 */
export async function largeDeal(made: ReturnType<typeof make>, name = 'Proseware') {
  await made.store.boot();
  const before = new Set(Object.keys(made.store.get().deals));
  await made.store.dispatch(CreateDeal, { name, folders: [] });
  const dealId = Object.values(made.store.get().deals).find((deal) => !before.has(deal.id))!.id;
  await mockFirstPass(made.repo, dealId, made.opts);
  await made.store.loadDeal(dealId);
  for (let i = 0; i < FINDINGS; i++) {
    const input = { dealId, title: `Finding ${i}`, workstream: 'Legal' };
    await made.store.dispatch(CreateFinding, input, { quiet: true });
  }
  const imported = await made.store.dispatch(ImportQuestions, { dealId, rows: questionRows() });
  expectOk(imported);
  return dealId;
}

/** A deal with nothing in it: the actions refuse a deal the store lacks, so a test that needs only one makes it. */
export async function emptyDeal(made: ReturnType<typeof make>, name = 'Proseware') {
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name, folders: [] });
  return Object.values(made.store.get().deals)[0].id;
}

/** How many operations the store holds. */
export const operations = (store: Store) => Object.keys(store.get().ops).length;

/** Boot a second Store with the same services without loading the deal. */
export async function freshStore(store: Store, dealId: string) {
  const fresh = new Store({ ...store.services });
  await fresh.boot();
  expect(fresh.get().dealLoad[dealId]).not.toBe('loaded');
  return fresh;
}

/** Two questions of one number: a twin of question `index` is written, and a store is booted over the same repo. */
export async function withTwinQuestion(made: ReturnType<typeof make>, dealId: string, index: number) {
  const first = dealQuestions(made.store.get(), dealId)[index];
  const twin = { ...first, id: ids.next('q'), text: 'A twin' };
  const write = { kind: 'question' as const, id: twin.id, data: twin, expectedRev: null };
  const written = await made.repo.transaction({
    writes: [write],
    index: { dealId, add: [{ kind: 'question' as const, id: twin.id }] },
  });
  expectOk(written);
  const again = make({ repo: made.repo });
  await again.store.boot();
  return { again, first, twin };
}

/** Makes the repo refuse to list any deal's records, as a store that cannot load a deal sees it. */
export function failDealLoads(made: ReturnType<typeof make>) {
  const list = made.repo.list.bind(made.repo);
  made.repo.list = (async (kind: any, dealId?: string) =>
    dealId ? { ok: false, error: { kind: 'failed', message: 'disk on fire' } } : list(kind, dealId)) as any;
}

/** Two deals of one name, as the store holds them (the mock first pass renames a deal), and their ids. */
export async function twoDealsOfOneName(made: ReturnType<typeof make>) {
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealIds = Object.keys(made.store.get().deals);
  return { dealIds, name: made.store.get().deals[dealIds[0]].name };
}

export const refusal = (result: { ok: boolean; error?: Failure }) => (result.ok ? null : result.error);
