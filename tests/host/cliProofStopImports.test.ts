// @vitest-environment node
// The proof (#2009), imports and checks that are interrupted: for each, its model call is held, the person closes the
// command's terminal, and then the same command runs again and works, the work finished before is kept, the failure
// log holds no stop, and `stop host` completes.
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, TestRunner, vi } from 'vitest';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { qaWorkbook } from '../cli/proof/workbook';
import { holdsUnder, killCli, noFailures, startCli, type Holds } from './cliProofStopKit';
import { processTimeout } from './hostLifecycleHarness';
import { hasHostOffice } from './hostWorkData';

const office = test.skipIf(!hasHostOffice);
let program: Awaited<ReturnType<typeof buildProofProgram>>;
let root: string;
let pc: Pc;
let holds: Holds;
beforeAll(async () => {
  program = await buildProofProgram('tests/cli/proof/standInHold.ts');
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-stop-imports-'));
  holds = holdsUnder(root);
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

const CHECKLIST = [
  'Section: Legal',
  'The lock-up ratio is the same in the credit agreement and the term sheet',
  'The term sheet is signed',
  'The financial model has been audited',
].join('\n');
const ISSUES = ['Lock-up ratio differs between documents', 'Permit appeal is pending'].join('\n');

type Kind = Parameters<Holds['hold']>[0];

/** End a command's own held model call by closing its terminal, then let future calls answer (#2009). */
async function interrupted(kind: Kind, ...argv: string[]) {
  holds.hold(kind);
  const first = startCli(pc, program.file, holds.env, ...argv);
  await holds.held(kind);
  await killCli(first);
  await holds.ended(kind);
  holds.release(kind);
}

office('the import proof starts a team and indexes its deal', async () => {
  pc = profile(program.file, path.join(root, 'pc'), holds.env);
  await startTeam(pc, root, writeDataRoom(root));
}, processTimeout);

office('an interrupted checklist preview frees the import for the next preview', async () => {
  await interrupted('CHECKLIST', 'import', 'items', '--preview', '--layer', 'broad', '--text', CHECKLIST);
  const preview = done(await pc.json('import', 'items', '--preview', '--layer', 'broad', '--text', CHECKLIST));
  done(await pc.json('import', 'items', '--preview-handle', preview.preview));
  expect(done(await pc.json('items', '--deal', '1')).items).toHaveLength(3);
  await noFailures(pc);
}, processTimeout);

office('the imported checklist can be checked', async () => {
  done(await pc.json('check', '--deal', '1'));
  await noFailures(pc);
}, processTimeout);

let issuesDeal: string;
const issuesPreview = () => ['import', 'issues', '--preview', '--text', ISSUES, '--deal', issuesDeal];

office('interrupting the only caller stops the issues list read', async () => {
  const { id } = done(await pc.json('add', 'deals', '--name', 'Issues List Proof', '--folders', '[]'));
  issuesDeal = id;
  await interrupted('ISSUES', ...issuesPreview());
}, processTimeout);

office('an interrupted workstream preview frees the issues list for the next import', async () => {
  const preview = issuesPreview();
  // its points are sorted into workstreams in the same shared read
  await interrupted('POINTS', ...preview);
  const previewed = done(await pc.json(...preview));
  expect(previewed.items).toHaveLength(2);
  // bringing the points in makes no model call here, so there is nothing to hold; it works after the stops
  expect(done(await pc.json('import', 'issues', '--doc', JSON.stringify(previewed.doc), '--points',
    JSON.stringify(previewed.items), '--deal', issuesDeal))).toMatchObject({ created: 2 });
  await noFailures(pc);
}, processTimeout);

let unresolved: { points: { kind: string; key: string }[] };
office('an interrupted unresolved preview frees its wording for the next preview', async () => {
  // the points' wording ends with its only caller, and the next preview phrases it again
  await interrupted('UNRESOLVED', 'add', 'unresolved', '--preview', '--deal', '1');
  unresolved = done(await pc.json('add', 'unresolved', '--preview', '--deal', '1'));
  expect(unresolved.points.map((point: { kind: string }) => point.kind)).toEqual(['finding', 'gap']);
}, processTimeout);

office('retry keeps both unresolved points after the interrupted preview', async () => {
  const retry = ['retry', 'unresolved', '--points', JSON.stringify([unresolved.points[0]]),
    '--keys', JSON.stringify([unresolved.points[1].key]), '--deal', '1'];
  // the retry phrases only points that failed; none did here, so it asks the model nothing and simply works
  expect(done(await pc.json(...retry)).points).toHaveLength(2);
  await noFailures(pc);
}, processTimeout);

let asked: { text: string; chat: { key: string }; messageId: string; suggestions: { questionId: string }[] };
let question: { text: string };
office('the deal receives questions and an answer with suggestions', async () => {
  const questions = portfolioQuestions();
  expect(questions.length).toBeGreaterThanOrEqual(2_000);
  const { file } = await qaWorkbook(root, undefined, questions);
  const preview = done(await pc.json('import', 'questions', '--preview', '-f', file, '--deal', '1'));
  await approved(pc, 'import', 'questions', '-f', file, '--preview-id', preview.previewId, '--deal', '1');
  const imported = done(await pc.json('questions', '--deal', '1'));
  expect(imported.total).toBe(questions.length);
  [question] = imported.items;
  asked = done(await pc.json('ask', '--message', 'What is the lock-up?', '--deal', '1'));
}, processTimeout);

office('an interrupted answer check frees the next answer check', async () => {
  const answerCheck = ['check', 'answers', '--question', question.text, '--answer', asked.text, '--deal', '1'];
  await interrupted('VERDICT', ...answerCheck);
  expect(done(await pc.json(...answerCheck))).toMatchObject({ verdict: 'partly' });
  await noFailures(pc);
}, processTimeout);

office('an interrupted suggestion check frees the next suggestion check', async () => {
  const [suggested] = asked.suggestions;
  const suggestionCheck = ['check', 'suggestions', '--conversation', asked.chat.key, '--answer-id', asked.messageId,
    '--question-id', suggested.questionId];
  await interrupted('VERDICT', ...suggestionCheck);
  expect(done(await pc.json(...suggestionCheck))).toMatchObject({ verdict: 'partly' });
  await noFailures(pc);
}, processTimeout);

office('stop drafting identifies the active batch in JSON and text', async () => {
  const stopArgs = ['stop', 'drafting', '--deal', '1'];
  const { deal } = done(await pc.json('status', '--deal', '1'));
  for (const format of ['json', 'text']) {
    holds.hold('DRAFT');
    const waiting = await pc.json('draft', 'all', '--deal', '1');
    expect(waiting.code).toBe(3);
    const running = pc.json('--approve', waiting.body.data.receipt);
    try {
      await holds.held('DRAFT');
      if (format === 'json') {
        expect(done(await pc.json(...stopArgs))).toEqual({ outcome: 'stopped', dealId: deal.id });
      } else {
        const stopped = await pc.run(stopArgs);
        expect(stopped.code, stopped.stdout + stopped.stderr).toBe(0);
        expect(stopped.stdout).toContain(`Stopping Draft All for deal ${deal.id}`);
        expect(stopped.stdout.split('\n')).not.toContain('null');
      }
    } finally {
      holds.release('DRAFT');
      await running;
    }
    const entries = done(await running);
    if (format === 'json') expect(entries).toContainEqual({ questionId: expect.any(String), outcome: 'skipped' });
  }
}, processTimeout);

office('stop host completes after the interrupted imports and checks', async () => {
  expect(TestRunner.getCurrentTest()?.timeout).toBe(processTimeout);
  expect(done(await pc.json('stop', 'host'))).toEqual({ host: 'stopped' });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
