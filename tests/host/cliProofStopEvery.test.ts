// @vitest-environment node
// The proof (#2009), commands that are interrupted: for each long command, its model call is held, the person closes
// the command's terminal, and then the deal is free for the same command, finished work is kept, the failure log
// holds no stop, and `stop host` completes.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { pdf, put } from '../e2e/kit';
import { allPages, approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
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
const resumedBatchMarker = () => path.join(root, 'resumed-batch');
beforeAll(async () => {
  program = await buildProofProgram('tests/cli/proof/standInStopEvery.ts', { localFolderFixture: true });
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-stop-every-'));
  holds = holdsUnder(root);
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

const CHECKLIST = [
  'Section: Legal',
  'The lock-up ratio is the same in the credit agreement and the term sheet',
  'The term sheet is signed',
  'The financial model has been audited',
].join('\n');

/** A shared check's watcher looks every `timings.roundWatch` (10 s): long enough for it to have looked again. */
const WATCH_TWICE_MS = 12_000;

/** Questions in the proof's Q&A log: deal scale, so Draft All runs a long batch with its workers. */
const QUESTIONS = 2000;
/** Draft All's workers (src/app/actions/draftAll.ts): each holds its next draft once the first ones finished. */
const WORKERS = 4;

office('a deal is checked against its checklist', async () => {
  pc = profile(program.file, path.join(root, 'pc'), {
    ...holds.env, PUNCHLIST_PROOF_RESUMED_BATCH: resumedBatchMarker(),
  });
  await startTeam(pc, root, writeDataRoom(root));
  const preview = done(await pc.json('import', 'items', '--preview', '--layer', 'broad', '--text', CHECKLIST));
  done(await pc.json('import', 'items', '--preview-handle', preview.preview));
  done(await pc.json('check', '--deal', '1'));
}, processTimeout);

office('the deal receives the full Q&A log', async () => {
  const { file } = await qaWorkbook(root, QUESTIONS);
  const questions = done(await pc.json('import', 'questions', '--preview', '-f', file, '--deal', '1'));
  await approved(pc, 'import', 'questions', '-f', file, '--preview-id', questions.previewId, '--deal', '1');
  expect(done(await pc.json('questions', '--deal', '1')).total).toBe(QUESTIONS);
  await noFailures(pc);
}, processTimeout);

office('an interrupted ask answers from what it found, and the next ask works', async () => {
  holds.hold('CHAT');
  const first = startCli(pc, program.file, holds.env, 'ask', '--message', 'What is the lock-up?', '--deal', '1');
  await holds.held('CHAT');
  await killCli(first);
  await pause(1500);
  // Stop answers from what was found (docs/decisions.md): the turn in flight is let finish, not cut
  expect(holds.count('CHAT', 'ended')).toBe(0);
  holds.release('CHAT');
  const stopped = await until('the interrupted answer to be saved', async () => done(await pc.json('chats', '1',
    '--deal', '1')), (chat) => chat.messages[1]?.state !== 'answering');
  expect(stopped.messages[1]).toMatchObject({ state: 'done', research: { steps: [{ kind: 'stop' }] } });
  const again = done(await pc.json('ask', '--message', 'What is the lock-up now?', '--deal', '1'));
  expect(again.state).toBe('done');
  await noFailures(pc);
}, processTimeout);

office('an interrupted check frees the deal for the next check and keeps its findings', async () => {
  holds.hold('CHECK');
  const first = startCli(pc, program.file, holds.env, 'check', '--deal', '1');
  await holds.held('CHECK');
  await killCli(first);
  await holds.ended('CHECK');
  // the stopped check owned its round's reading: nothing in the background asks the model again (#2009)
  const asked = holds.count('CHECK', 'asked');
  await pause(WATCH_TWICE_MS);
  expect(holds.count('CHECK', 'asked')).toBe(asked);
  holds.release('CHECK');
  expect(done(await pc.json('check', '--deal', '1'))).toMatchObject({ checklistItems: 3 });
  expect(done(await pc.json('findings', '--deal', '1')).items).toHaveLength(1);
  await noFailures(pc);
}, processTimeout);

office('an interrupted brief frees the deal for the next brief', async () => {
  holds.hold('BRIEF');
  const first = startCli(pc, program.file, holds.env, 'brief', '--deal', '1');
  await holds.held('BRIEF');
  await killCli(first);
  await holds.ended('BRIEF');
  holds.release('BRIEF');
  expect(done(await pc.json('brief', '--deal', '1')).paragraphs).toHaveLength(1);
  await noFailures(pc);
}, processTimeout);

async function drafts() {
  const { rows } = await allPages(pc, (data) => data.items, 'questions', '--deal', '1');
  return rows as { id: string; draft?: { status: string } }[];
}

const completed = (row: Awaited<ReturnType<typeof drafts>>[number]) =>
  row.draft?.status === 'found' || row.draft?.status === 'none';

let found: Set<string>;
office('an interrupted Draft All keeps the drafts it finished', async () => {
  const finished = 37;
  holds.hold('DRAFT', finished);
  const waiting = await pc.json('draft', 'all', '--deal', '1');
  expect(waiting.code).toBe(3);
  const first = startCli(pc, program.file, holds.env, '--approve', waiting.body.data.receipt);
  // every worker holds its next draft, so the first drafts have all finished
  await holds.held('DRAFT', WORKERS);
  await killCli(first);
  await holds.ended('DRAFT', WORKERS);
  holds.release('DRAFT');
  // a draft ends with a response found or none in the documents; the ones in flight ended, not failed as a service's
  const rows = await drafts();
  expect(rows.filter(completed)).toHaveLength(finished);
  expect(rows.filter((row) => row.draft?.status === 'failed')).toHaveLength(WORKERS);
  found = new Set(rows.filter((row) => row.draft?.status === 'found').map(({ id }) => id));
}, processTimeout);

office('the next Draft All drafts only the rest', async () => {
  // the deal is free: the next Draft All runs, and drafts every question without a found response (#2009)
  const marker = resumedBatchMarker();
  writeFileSync(marker, '');
  const redrafted = await approved(pc, 'draft', 'all', '--deal', '1')
    .then((result) => result.data.map((entry: { questionId: string }) => entry.questionId))
    .finally(() => rmSync(marker, { force: true }));
  expect(redrafted).toHaveLength(QUESTIONS - found.size);
  expect(redrafted.filter((id: string) => found.has(id))).toEqual([]);
}, processTimeout);

office('every question has a completed draft and no stop was logged as a failure', async () => {
  expect((await drafts()).filter(completed)).toHaveLength(QUESTIONS);
  await noFailures(pc);
}, processTimeout);

office('an interrupted look for new documents leaves the look running, and it reads the new document', async () => {
  put(path.join(root, 'vdr'), '02 Legal/Side letter.pdf', pdf('side letter lock-up 1.25x', 2));
  holds.hold('AFFECTS');
  const first = startCli(pc, program.file, holds.env, 'scan', 'docs', '--deal', '1');
  await holds.held('AFFECTS');
  await killCli(first);
  // the look is the deal's own work, shared by every caller, so a caller's stop leaves its model call running (#2009)
  await pause(1500);
  expect(holds.count('AFFECTS', 'ended')).toBe(0);
  holds.release('AFFECTS');
  await until('the new document to be read', () => pc.json('status', '--deal', '1'),
    (status) => status.body?.data?.indexing?.files === 4);
  expect(done(await pc.json('scan', 'docs', '--deal', '1'))).toEqual({ outcome: 'same' });
  await noFailures(pc);
}, processTimeout);

office('stop host completes after the interrupted commands', async () => {
  expect(done(await pc.json('stop', 'host'))).toEqual({ host: 'stopped' });
});
