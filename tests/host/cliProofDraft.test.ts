// @vitest-environment node
// The proof (#1739), the question side: drafting, using and discarding responses, Draft All, answers and unresolved
// points.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { runDraftAll } from '../../src/app/actions/draftAll';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { prepareImport, suggestMapping } from '../../src/domain/importExport';
import { ok, resultValue } from '../../src/domain/result';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { recoveryApp, recoveryDeal } from '../app/recoveryKit';
import { waitedTestTimeout } from '../deadlines';
import { auditScale } from '../fixtures/auditScale';
import { deferred } from '../fixtures/deferred';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { hasHostOffice } from './hostWorkData';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { qaWorkbook } from '../cli/proof/workbook';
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
let pc: Pc;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-draft-'));
}, processTimeout * 3);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, waitedTestTimeout);

const questionsOf = async (...flags: string[]) => done(await pc.json('questions', ...flags, '--deal', '1')).items;

office('questions are drafted, used and discarded, then Draft All answers the rest', async () => {
  pc = profile(program.file, path.join(root, 'pc'), { PUNCHLIST_PROOF_UNHANDLED: path.join(root, 'unhandled.jsonl') });
  await startTeam(pc, root, writeDataRoom(root));
  const { file } = await qaWorkbook(root, 30);
  const preview = done(await pc.json('import', 'questions', '--preview', '-f', file, '--deal', '1'));
  await approved(pc, 'import', 'questions', '-f', file, '--preview-id', preview.previewId, '--deal', '1');
  const [first, second] = await questionsOf();

  const drafted = done(await pc.json('draft', 'questions', '--question-id', first.id, '--deal', '1'));
  expect(drafted).toMatchObject({ outcome: expect.any(String) });
  done(await pc.json('use', 'drafts', '--question-id', first.id, '--deal', '1'));
  expect((await questionsOf('--text', first.text.split(' ')[0]))[0].id).toBeDefined();
  done(await pc.json('draft', 'questions', '--question-id', second.id, '--deal', '1'));
  done(await pc.json('discard', 'drafts', '--question-id', second.id, '--deal', '1'));

  // Draft All runs until it finishes; Stop is a command that reaches it from outside while it runs
  const waiting = await pc.json('draft', 'all', '--deal', '1');
  expect(waiting.code).toBe(3);
  const running = pc.json('--approve', waiting.body.data.receipt);
  let stopped = await pc.json('stop', 'drafting', '--deal', '1');
  let finished = false;
  void running.then(() => { finished = true; });
  while (stopped.code !== 0 && !finished) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    stopped = await pc.json('stop', 'drafting', '--deal', '1');
  }
  expect(done(await running)).toBeDefined();
  // once nothing is running, Stop says so as a refusal and not as a crash
  expect((await pc.json('stop', 'drafting', '--deal', '1')).body.error.code).toBe('notFound');
}, processTimeout * 6);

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
