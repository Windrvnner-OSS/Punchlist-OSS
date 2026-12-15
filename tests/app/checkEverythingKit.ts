// @vitest-environment node
// The deal and store the check-everything action tests share: a deal with its first pass done, `FINDINGS` more open
// findings and `QUESTIONS` imported questions, as a large data room has.
import { diligenceQuestions } from '../backend/dealList';
import { expectOk } from '../expectOk';
import { CreateFinding } from '../../src/app/commands/findings';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { CreateDeal } from '../../src/app/commands/deals';
import { Store } from '../../src/app/store';
import { MemoryLocal } from '../adapters/local';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { mockAi, mockDocuments, mockSession, mockFirstPass, type MockOptions } from '../adapters/mocks';
import { memRepo } from '../adapters/memRepo';

let tick = 0;
const clock = { now: () => new Date(Date.UTC(2026, 10, 9, 16, 0, 0, tick++)).toISOString() };
let seq = 0;
const ids = { next: (prefix: string) => `${prefix}_01HXXXXXXXXXXXXXXXXV${String(seq++).padStart(6, '0')}` };
export const FINDINGS = 150;
export const QUESTIONS = 2000;

export function make(ai: Record<string, unknown> = {}) {
  const opts: MockOptions = { latency: [0, 0] };
  const repo = memRepo(clock.now);
  const store = new Store({
    repo,
    ai: { ...mockAi(opts, repo), ...ai } as any,
    docs: mockDocuments(opts),
    fs: {},
    sheets: csvCodec,
    session: mockSession(opts),
    local: new MemoryLocal(),
    clock,
    ids,
  });
  return { store, repo, opts };
}

/** The rows of a Q&A log with `QUESTIONS` distinct questions. */
const wording = diligenceQuestions();
const questionRows = () => Array.from({ length: QUESTIONS }, (_, index) => ({
  n: index + 1,
  text: wording[index],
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
export async function largeDeal(made: ReturnType<typeof make>) {
  await made.store.boot();
  await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
  const dealId = Object.values(made.store.get().deals)[0].id;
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
