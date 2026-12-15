// @vitest-environment node
// The proof (#1739), the question side: drafting, using and discarding responses, Draft All, answers and unresolved
// points.
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { runDraftAll } from '../../src/app/actions/draftAll';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import { ok, resultValue } from '../../src/domain/result';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { recoveryApp, recoveryDeal } from '../app/recoveryKit';
import { draftProofTimeout } from '../deadlines';
import { auditScale } from '../fixtures/auditScale';
import { deferred } from '../fixtures/deferred';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { hasHostOffice } from './hostWorkData';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { allPages, approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { importQaCsv } from '../cli/proof/qaCsv';
import { holdsUnder } from './cliProofStopKit';
import type { Question } from '../../src/domain/model';
import { processTimeout } from './hostLifecycleHarness';

import { describeCatalog } from '../../src/app/catalog';
import { RequestDraft } from '../../src/app/commands/drafts';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { TYPED_NAMES } from '../../src/app/typedNames';
import { POSITIONALS } from '../../src/cli/positionals';
import { dealWithQuestion, make } from '../app/draftsFixture';
import { setup } from '../cli/runnerHarness';

const office = test.skipIf(!hasHostOffice);
let program: { dir: string; file: string };
let root: string;
beforeAll(async () => {
  program = await buildProofProgram('tests/cli/proof/standInHold.ts', {
    proofPageSize: portfolioQuestions().length,
  });
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-draft-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

const citedResponse = ['The lock-up is 1.25x in the agreement.', { cite: 1, before: ' ' }];
const headers = ['No.', 'Question', 'Response', 'Status'];
const listQuestions = async (pc: Pc): Promise<Question[]> => (
  await allPages(pc, (data) => data.items, 'questions', '--deal', '1')
).rows;

function logRows() {
  return portfolioQuestions().map((text, at) => {
    const n = at + 1;
    const open = at % 197 === 0;
    const status = open ? 'open' : at % 2 ? 'closed' : 'answered';
    const response = status === 'answered' ? `Supporting schedule ${n} has been provided.` : '';
    return { n, text, response, status };
  });
}

function qaGrid(rows: ReturnType<typeof logRows>) {
  return [headers, ...rows.map((row) => [String(row.n), row.text, row.response, row.status])];
}

office('Draft All writes only the eligible questions in a mixed portfolio', async () => {
  const home = path.join(root, 'complete');
  const pc = profile(program.file, path.join(home, 'pc'));
  await startTeam(pc, home, writeDataRoom(home));
  const expected = logRows();
  await importQaCsv(pc, home, qaGrid(expected));
  const before = await listQuestions(pc);
  expect(before.map(({ n, text, response, status }) => ({ n, text, response, status }))).toEqual(expected);
  const [first, second] = before.filter((row) => row.status === 'open');
  const read = async (row: Question) => done(await pc.json('questions', String(row.n), '--deal', '1'));
  expect((await read(first)).id).toBe(first.id);
  expect((await read(second)).id).toBe(second.id);
  const draft = async (row: Question) => done(await pc.json('draft', 'questions', '--question-id', row.id,
    '--deal', '1'));
  expect(await draft(first)).toEqual({ questionId: first.id, outcome: 'drafted' });
  done(await pc.json('use', 'drafts', '--question-id', first.id, '--deal', '1'));
  expect(await read(first)).toMatchObject({ id: first.id, response: citedResponse });
  expect(await draft(second)).toEqual({ questionId: second.id, outcome: 'drafted' });
  done(await pc.json('discard', 'drafts', '--question-id', second.id, '--deal', '1'));
  expect((await read(second)).draft).toBeUndefined();

  const eligible = before.filter((row) => row.status === 'open' && row.id !== first.id);
  const drafted = new Set(eligible.map((row) => row.id));
  const { data } = await approved(pc, 'draft', 'all', '--deal', '1');
  expect(data).toEqual(eligible.map(({ id }) => ({ questionId: id, outcome: 'drafted' })));
  const after = await listQuestions(pc);
  expect(after.filter((row) => row.draft?.status === 'found').map(({ id, draft }) => ({ id, text: draft!.text })))
    .toEqual(eligible.map(({ id }) => ({ id, text: citedResponse })));
  const untouched = (row: Question) => row.id !== first.id && !drafted.has(row.id);
  expect(after.filter(untouched)).toEqual(before.filter(untouched));
}, draftProofTimeout);

office('Stop Draft All leaves the unreached questions untouched', async () => {
  const home = path.join(root, 'stop');
  const holds = holdsUnder(home);
  const pc = profile(program.file, path.join(home, 'pc'), holds.env);
  const { deal } = await startTeam(pc, home, writeDataRoom(home));
  const rows = logRows();
  await importQaCsv(pc, home, qaGrid(rows));
  const before = await listQuestions(pc);
  expect(before.map(({ n, text, response, status }) => ({ n, text, response, status }))).toEqual(rows);
  const eligible = before.filter((row) => row.status === 'open');

  const waiting = await pc.json('draft', 'all', '--deal', '1');
  expect(waiting.code).toBe(3);
  holds.hold('DRAFT');
  const running = pc.json('--approve', waiting.body.data.receipt);
  try {
    await Promise.race([holds.held('DRAFT', 4), running.then((result) => {
      throw new Error(`Draft All ended before the four in-flight requests: ${result.stdout}`);
    })]);
    expect(holds.count('DRAFT', 'asked')).toBe(4);
    expect(done(await pc.json('stop', 'drafting', '--deal', '1'))).toEqual({ outcome: 'stopped', dealId: deal.id });
  } finally {
    holds.release('DRAFT');
    await running;
  }
  expect(done(await running)).toEqual(eligible.map(({ id }, at) => ({
    questionId: id, outcome: at < 4 ? 'drafted' : 'skipped',
  })));
  const started = new Set(eligible.slice(0, 4).map(({ id }) => id));
  const after = await listQuestions(pc);
  expect(after.filter((row) => !started.has(row.id))).toEqual(before.filter((row) => !started.has(row.id)));
  expect((await pc.json('stop', 'drafting', '--deal', '1')).body.error?.code).toBe('notFound');
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;

test('Question shows earlier draft and citations', async () => {
  const text = 'The agreement requires 1.25x. [^1]';
  const sources = [{ doc: 'Credit Agreement.pdf', docId: 'doc1', loc: 'p. 14' }];
  const earlier = { status: 'found' as const, text, sources };
  const replacement = { status: 'found' as const, text: 'The amended agreement requires 1.40x.', sources: [] };
  const replies = [earlier, replacement];
  const { store } = make({ draft: async () => ok(replies.shift()!) });
  const { dealId, qid } = await dealWithQuestion(store);
  const catalog = createCatalogSession(store);
  const cli = setup({ rows: TYPED_NAMES, descriptions: describeCatalog(), positionals: POSITIONALS,
    reply: catalog.dispatch });
  const request = async () => {
    const { opId } = resultValue(await store.dispatch(RequestDraft, { dealId, questionId: qid }));
    await store.settled(opId);
  };
  try {
    await request();
    const original = store.get().questions[qid].draft!;
    await request();
    const expected = { text: ['The agreement requires 1.25x.', { cite: 1, before: ' ' }],
      sources, forWording: original.forWording };
    expect(await cli.go('questions', '1', '--deal', dealId, '--format', 'json'), cli.err.join('')).toBe(0);
    const { draft } = JSON.parse(cli.out.join('')).data;
    expect(draft).toMatchObject({ ...replacement, earlier: expected });
    cli.out.length = 0;
    expect(await cli.go('questions', qid, '--deal', dealId), cli.err.join('')).toBe(0);
    expect(JSON.parse(cli.out.join('').split('Earlier draft\n')[1])).toEqual(expected);
  } finally {
    catalog.dispose();
    store.dispose();
    rmSync(cli.home, { recursive: true, force: true });
  }
});

test('Draft All waits for started workers and keeps both unexpected failures in worker order', async () => {
  const app = recoveryApp();
  const dealId = await recoveryDeal(app);
  const { store } = app;
  const columns = ['No.', 'Question'];
  const portfolio = portfolioQuestions();
  const input = auditScale((index) => [
    String(index + 1),
    portfolio[index] ?? `Provide the signed contract for storage site ${index - portfolio.length + 1}`,
  ]);
  const { rows } = prepareImport(input, suggestMapping(columns));
  resultValue(await store.dispatch(ImportQuestions, { dealId, rows }, { quiet: true }));
  expect(Object.keys(store.get().questions)).toHaveLength(2400);

  const realSettled = store.settled.bind(store);
  const gates = Array.from({ length: 4 }, () => deferred<void>());
  const operations = new Set<string>();
  let workers = 0;
  vi.spyOn(store, 'settled').mockImplementation(async (opId) => {
    // The dispatch key watches each effect first. Only delay the batch worker's own wait.
    if (!operations.has(opId)) {
      operations.add(opId);
      return realSettled(opId);
    }
    const gate = gates[workers++];
    await Promise.all([realSettled(opId), gate.promise]);
  });
  const notes: string[] = [];
  installErrorNotes(({ text }) => notes.push(text));
  try {
    const primary = new Error('First worker', { cause: 'Fixture model: erreur principale\nsecond line' });
    const secondary = new Error('Second worker', { cause: 'Fixture model: autre erreur\nsecond line' });
    const finished = vi.fn();
    const run = runDraftAll(store, dealId, undefined, false).then(
      (value) => ({ value }), (error: unknown) => ({ error }),
    ).finally(finished);
    await vi.waitFor(() => expect(workers).toBe(4));
    gates[1].reject(secondary);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(finished).not.toHaveBeenCalled();
    gates[0].reject(primary);
    gates[2].resolve();
    gates[3].resolve();
    expect(await run).toEqual({ error: primary });
    expect(store.get().activity.batch).toBeNull();
    const questions = Object.values(store.get().questions);
    expect(questions.filter((question) => question.draft?.status === 'none')).toHaveLength(4);
    expect(questions.filter((question) => question.draft === undefined)).toHaveLength(2396);
    expect(notes).toEqual(['Second worker: Fixture model: autre erreur\nsecond line']);
  } finally {
    installErrorNotes(undefined);
  }
}, 30_000);
