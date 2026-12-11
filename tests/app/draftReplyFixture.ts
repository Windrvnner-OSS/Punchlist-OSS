import { expectOk } from '../expectOk';
import { journalRecords } from '../adapters/journalFixtures';
import { expect, vi } from 'vitest';
import { FIRM } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { CreateDeal } from '../../src/app/commands/deals';
import { RequestDraft } from '../../src/app/commands/drafts';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { MemoryLocal } from '../adapters/local';
import { MemoryFailures } from '../adapters/failures';
import { mockAi, mockDocuments, mockSession } from '../adapters/mocks';
import { dealQuestionRows } from '../fixtures/dealQuestionRows';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import type { Question } from '../../src/domain/model';
import { ok } from '../../src/domain/result';
import { readCsv } from '../../src/domain/sheets';
import { disk, memRepo, type Disk } from '../adapters/memRepo';

const mockedLimit = vi.hoisted(() => ({ replyTries: 5, replanNow: 10, failureLog: false }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = {
    ...actual.control.limits,
    get replyTries() { return mockedLimit.replyTries; },
    get replanNow() { return mockedLimit.replanNow; },
  };
  const debug = { ...actual.control.debug, get failureLog() { return mockedLimit.failureLog; } };
  return { ...actual, control: { ...actual.control, limits, debug } };
});

export const limit = mockedLimit;

let elapsed = 0;
export const clock = { now: () => new Date(Date.UTC(2026, 10, 17, 10, 0, 0, elapsed++)).toISOString() };

export function advanceClock(ms: number) {
  elapsed += ms;
}

let seq = 0;
export const ids = { next: (prefix: string) => `${prefix}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };
export const TEXT = 'The cap is 20% of the contract price.';

function rowsFrom(csv: string) {
  const parsed = readCsv(new TextEncoder().encode(csv));
  if (!parsed.ok) throw new Error('csv');
  return prepareImport(parsed.value.rows, suggestMapping(parsed.value.columns)).rows;
}

export type DraftRows = ReturnType<typeof rowsFrom>;

/** A Store on this PC's disk, with every draft held open until the test lets the model answer. */
export function open(d: Disk, local = new MemoryLocal(), clk = clock) {
  const opts = { latency: [0, 0] as [number, number] };
  const repo = memRepo(clk.now, d);
  let answer!: () => void;
  const held = new Promise<void>((resolve) => { answer = resolve; });
  const ai = {
    ...mockAi(opts, repo),
    draft: async () => {
      await held;
      return ok({
        status: 'found' as const, text: TEXT, sources: [{ doc: 'EPC contract.pdf', loc: 'p. 82', docId: 'doc_epc' }],
      });
    },
  };
  const fs = {};
  const docs = mockDocuments(opts);
  const session = mockSession(opts);
  const failures = new MemoryFailures();
  const store = new Store({ repo, ai, docs, fs, sheets: csvCodec, session, local, failures, clock: clk, ids });
  Object.assign(store.replyWait, { first: 20, max: 80 });
  return { store, repo, answer, local, failures };
}

/** The held-notice proof uses distinct model replies as well as distinct imported questions. */
export function usePortfolioDrafts(store: Store) {
  const answers = new Map(dealQuestionRows(2000).map((row) => [row.text, row]));
  const draft = store.services.ai.draft!;
  store.services.ai.draft = async (input) => {
    const original = await draft(input);
    if (!original.ok || original.value.status !== 'found') return original;
    const row = answers.get(input.questionText);
    if (!row) throw new Error(`No fixture response for ${input.questionText}`);
    return ok({ status: 'found' as const, text: row.response, sources: [row.source] });
  };
}

function portfolioRows(openOnes?: (index: number) => boolean) {
  const quote = (text: string) => `"${text.replaceAll('"', '""')}"`;
  const entries = dealQuestionRows(2000).map(({ number, text, response, workstream }, index) => [
    number, quote(text), !openOnes || openOnes(index) ? '' : quote(response), quote(workstream),
  ].join(','));
  return rowsFrom(['No.,Question,Response,Workstream', ...entries].join('\n'));
}

/** A deal of 2,000 questions on this PC; with `openOnes`, only those indices lack a response. */
export async function world(openOnes?: (i: number) => boolean, putQuestions = importQuestions) {
  const d = disk();
  const pc = open(d);
  await pc.store.boot();
  await pc.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.values(pc.store.get().deals)[0].id;
  await pc.store.loadDeal(dealId);
  await putQuestions(pc.store, dealId, portfolioRows(openOnes));
  const qs = () => Object.values(pc.store.get().questions).filter((q) => q.dealId === dealId).sort((a, b) => a.n - b.n);
  expect(qs()).toHaveLength(2000);
  const draft = async (q: Question) => {
    const result = await pc.store.dispatch(RequestDraft, { dealId, questionId: q.id });
    expectOk(result);
    return result.ok ? result.value.opId : '';
  };
  return { ...pc, d, dealId, qs, draft, now: (id: string) => pc.store.get().questions[id] };
}

export type World = Awaited<ReturnType<typeof world>>;

async function importQuestions(store: Store, dealId: string, rows: DraftRows) {
  expectOk(await store.dispatch(ImportQuestions, { dealId, rows }, { quiet: true }));
}

/** Every line in the shared folder that writes this question with the draft found. */
export function draftLines(w: World, id: string) {
  return w.repo.shared.list()
    .flatMap((name) => (w.repo.shared.read(name) ?? '').split('\n'))
    .filter((line) => line.includes(id) && line.includes('"status":"found"'));
}

/** Draft replies the local journal still holds as not written. */
export function pendingApply({ repo }: Pick<World, 'repo'>): number {
  const entries = journalRecords(Buffer.from(repo.local.read('ops.json') ?? '')) as Record<string, {
    data: { command: string; state: string };
  }>;
  return Object.values(entries).filter(({ data }) =>
    data.command === 'ApplyDraft' && (data.state === 'pending' || data.state === 'interrupted')).length;
}

/** Seed the same saved questions without charging draft tests for retaining an unrelated import receipt. */
export async function seedQuestions(store: Store, dealId: string, rows: DraftRows) {
  const input = ImportQuestions.input.parse({ dealId, rows });
  const opId = ids.next('op');
  const at = clock.now();
  const actor = store.get().user?.name ?? 'Unknown';
  const context = { at, actor, firm: FIRM, opId, ids, commands: store.commands };
  const planned = ImportQuestions.plan(store.get(), input, context);
  if (!planned.ok) throw new Error(planned.error.message);
  const { upserts, index } = planned.value;
  const seeded = await store.services.repo.transaction({
    writes: upserts.map(({ kind, record, expectedRev }) => ({ kind, id: record.id, data: record, expectedRev })),
    index,
  });
  if (!seeded.ok) throw new Error(seeded.error.message);
  await store.retryDeal(dealId);
}
