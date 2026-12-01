// A deal as a large data room has it, for the Node tests of the actions: the app's own paths create it (#1625).
import { expect } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockFirstPass, mockSession, type MockOptions } from '../../src/adapters/mocks';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateFinding } from '../../src/app/commands/findings';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { Store } from '../../src/app/store';
import type { Failure } from '../../src/domain/result';
import type { FileSystem, SpreadsheetCodec } from '../../src/ports';
import { memRepo } from '../adapters/memRepo';

let tick = 0;
const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 16, 0, 0, tick++)).toISOString() };
let seq = 0;
const ids = { next: (prefix: string) => `${prefix}_01HXXXXXXXXXXXXXXXXV${String(seq++).padStart(6, '0')}` };
export const FINDINGS = 150;
export const QUESTIONS = 2000;

type Overrides = { ai?: Record<string, unknown>; fs?: Partial<FileSystem>; document?: SpreadsheetCodec['document'] };

/** A Store over the mock services, with `overrides` laid over the model service, the files and the Word maker. */
export function make(overrides: Overrides = {}) {
  const opts: MockOptions = { latency: [0, 0] };
  const repo = memRepo(clock.now);
  const fs: FileSystem = {
    pickFolders: null,
    pathFor: null,
    save: async () => ({ ok: true as const, value: 'saved' as const }),
    ...overrides.fs,
  };
  const store = new Store({
    repo,
    ai: { ...mockAi(opts, repo), ...overrides.ai } as any,
    docs: mockDocuments(opts),
    fs,
    sheets: { ...csvCodec, ...(overrides.document ? { document: overrides.document } : {}) },
    session: mockSession(opts),
    local: new MemoryLocal(),
    clock,
    ids,
  });
  return { store, repo, opts };
}

/** The rows of a Q&A log with `QUESTIONS` distinct questions. */
const questionRows = () => Array.from({ length: QUESTIONS }, (_, index) => ({
  n: index + 1,
  text: `Question ${index + 1}: does clause ${index + 1} of the facility agreement bind the borrower?`,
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
  await mockFirstPass(made.repo, dealId, `Project ${name}`, made.opts);
  await made.store.loadDeal(dealId);
  for (let i = 0; i < FINDINGS; i++) {
    const input = { dealId, title: `Finding ${i}`, workstream: 'Legal' };
    await made.store.dispatch(CreateFinding, input, { quiet: true });
  }
  const imported = await made.store.dispatch(ImportQuestions, { dealId, mode: 'append', rows: questionRows() });
  expect(imported.ok).toBe(true);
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

/** A second window over the same records: a store of its own that has booted but not loaded the deal. */
export async function freshStore(store: Store, dealId: string) {
  const fresh = new Store({ ...store.services });
  await fresh.boot();
  expect(fresh.get().dealLoad[dealId]).not.toBe('loaded');
  return fresh;
}

export const refusal = (result: { ok: boolean; error?: Failure }) => (result.ok ? null : result.error);
