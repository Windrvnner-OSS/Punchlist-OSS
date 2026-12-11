// @vitest-environment node
// The proof (#2009), imports and checks that are interrupted: for each, its model call is held, the person closes the
// command's terminal, and then the same command runs again and works, the work finished before is kept, the failure
// log holds no stop, and `stop host` completes.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { waitedTestTimeout } from '../deadlines';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { qaWorkbook } from '../cli/proof/workbook';
import { holdsUnder, killCli, noFailures, startCli, type Holds } from './cliProofStopKit';
import { processTimeout } from './hostLifecycleHarness';
import { hasHostOffice } from './hostWorkData';

const office = test.skipIf(!hasHostOffice);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let program: Awaited<ReturnType<typeof buildProofProgram>>;
let root: string;
let pc: Pc;
let holds: Holds;
beforeAll(async () => {
  program = await buildProofProgram('tests/cli/proof/standInHold.ts');
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-stop-imports-'));
  holds = holdsUnder(root);
}, processTimeout * 3);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, waitedTestTimeout);

const CHECKLIST = [
  'Section: Legal',
  'The lock-up ratio is the same in the credit agreement and the term sheet',
  'The term sheet is signed',
  'The financial model has been audited',
].join('\n');
const ISSUES = ['Lock-up ratio differs between documents', 'Permit appeal is pending'].join('\n');

type Kind = Parameters<Holds['hold']>[0];

/**
 * Run a command with its `kind` of model ask held, close its terminal once the ask is held, and then let the model
 * answer again. A command's own call ends with its stop; so does a read the command alone waits on (#2009). A read
 * another caller still waits on goes on: `shared` checks that it was not ended.
 */
async function interrupted(kind: Kind, shared: 'own' | 'shared', ...argv: string[]) {
  holds.hold(kind);
  const first = startCli(pc, program.file, holds.env, ...argv);
  await holds.held(kind);
  await killCli(first);
  if (shared === 'own') await holds.ended(kind);
  else await pause(1500);
  if (shared === 'shared') expect(holds.count(kind, 'ended')).toBe(0);
  holds.release(kind);
}

office('an interrupted checklist preview frees the import for the next preview', async () => {
  pc = profile(program.file, path.join(root, 'pc'), holds.env);
  await startTeam(pc, root, writeDataRoom(root));
  await interrupted('CHECKLIST', 'own', 'import', 'items', '--preview', '--layer', 'broad', '--text', CHECKLIST);
  const preview = done(await pc.json('import', 'items', '--preview', '--layer', 'broad', '--text', CHECKLIST));
  done(await pc.json('import', 'items', '--preview-handle', preview.preview));
  expect(done(await pc.json('items', '--deal', '1')).items).toHaveLength(3);
  done(await pc.json('check', '--deal', '1'));
  await noFailures(pc);
}, processTimeout * 2);

office('an interrupted issues list preview and import free the list for the next one', async () => {
  const { id: dealId } = done(await pc.json('add', 'deals', '--name', 'Issues List Proof', '--folders', '[]'));
  const preview = ['import', 'issues', '--preview', '--text', ISSUES, '--deal', dealId];
  // the list's read ends when its only caller stops
  await interrupted('ISSUES', 'own', ...preview);
  // its points are then sorted into workstreams, in the same shared read
  await interrupted('POINTS', 'own', ...preview);
  const previewed = done(await pc.json(...preview));
  expect(previewed.items).toHaveLength(2);
  // bringing the points in makes no model call here, so there is nothing to hold; it works after the stops
  expect(done(await pc.json('import', 'issues', '--doc', JSON.stringify(previewed.doc), '--points',
    JSON.stringify(previewed.items), '--deal', dealId))).toMatchObject({ created: 2 });
  await noFailures(pc);
}, processTimeout * 2);

office('an interrupted unresolved preview frees its wording for the next preview and retry', async () => {
  // the points' wording ends with its only caller, and the next preview phrases it again
  await interrupted('UNRESOLVED', 'own', 'add', 'unresolved', '--preview', '--deal', '1');
  const unresolved = done(await pc.json('add', 'unresolved', '--preview', '--deal', '1'));
  expect(unresolved.points.map((point: { kind: string }) => point.kind)).toEqual(['finding', 'gap']);
  const retry = ['retry', 'unresolved', '--points', JSON.stringify([unresolved.points[0]]),
    '--keys', JSON.stringify([unresolved.points[1].key]), '--deal', '1'];
  // the retry phrases only points that failed; none did here, so it asks the model nothing and simply works
  expect(done(await pc.json(...retry)).points).toHaveLength(2);
  await noFailures(pc);
}, processTimeout * 2);

office('an interrupted answer check and suggestion check free the next check', async () => {
  const { file } = await qaWorkbook(root, 6);
  const preview = done(await pc.json('import', 'questions', '--preview', '-f', file, '--deal', '1'));
  await approved(pc, 'import', 'questions', '-f', file, '--preview-id', preview.previewId, '--deal', '1');
  const [question] = done(await pc.json('questions', '--deal', '1')).items;
  const asked = done(await pc.json('ask', '--message', 'What is the lock-up?', '--deal', '1'));
  const answerCheck = ['check', 'answers', '--question', question.text, '--answer', asked.text, '--deal', '1'];
  await interrupted('VERDICT', 'own', ...answerCheck);
  expect(done(await pc.json(...answerCheck))).toMatchObject({ verdict: 'partly' });
  const [suggested] = asked.suggestions;
  const suggestionCheck = ['check', 'suggestions', '--conversation', asked.chat.key, '--answer-id', asked.messageId,
    '--question-id', suggested.questionId];
  await interrupted('VERDICT', 'own', ...suggestionCheck);
  expect(done(await pc.json(...suggestionCheck))).toMatchObject({ verdict: 'partly' });
  await noFailures(pc);
}, processTimeout * 2);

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
}, processTimeout * 2);

office('stop host completes after the interrupted imports and checks', async () => {
  expect(done(await pc.json('stop', 'host'))).toEqual({ host: 'stopped' });
}, processTimeout);
