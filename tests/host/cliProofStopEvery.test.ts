// @vitest-environment node
// The proof (#2009), commands that are interrupted: for each long command, its model call is held, the person closes
// the command's terminal, and then the deal is free for the same command, finished work is kept, the failure log
// holds no stop, and `stop host` completes.
import { processDeadlines } from '../setup/processDeadlines';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { buildProofProgram, profile, proofWait, stopHostsUnder, until } from '../cli/proof/program';
import { pdf, put } from '../e2e/kit';
import { allPages, approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { qaWorkbook } from '../cli/proof/workbook';
import { holdsUnder, killCli, noFailures, startCli, type Holds } from './cliProofStopKit';
import { proveFinishedOnDisk, provePendingPublication, receiptSnapshot } from './cliProofResumeDisk';
import { hasHostOffice } from './hostWorkData';

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const office = test.skipIf(!hasHostOffice);
let program: Awaited<ReturnType<typeof buildProofProgram>>;
let root: string;
let pc: Pc;
let holds: Holds;
const batchBarrier = () => path.join(root, 'resume-proof');
const peerHandoff = () => path.join(root, 'peer-left');
const checkWatch = () => path.join(root, 'check-watch');
const completedWatches = () => existsSync(checkWatch()) ? readFileSync(checkWatch(), 'utf8').split('\n').length - 1 : 0;

async function modelHandoff(kind: Parameters<Holds['held']>[0], event: 'asked' | 'ended', count = 1) {
  await vi.waitFor(() => expect(holds.count(kind, event), `${kind} model calls ${event}`).toBeGreaterThanOrEqual(count),
    proofWait(`${kind} model calls to be ${event}`));
}

const peerEvents = () => existsSync(peerHandoff()) ? readFileSync(peerHandoff(), 'utf8').split('\n') : [];

async function peerLeft(name: string) {
  await vi.waitFor(() => expect(peerEvents(), `the host acknowledged the ${name} peer's disconnect`).toContain(name),
    proofWait(`the host to acknowledge the ${name} peer’s disconnect`));
}
beforeAll(async () => {
  program = await buildProofProgram('tests/cli/proof/standInStopEvery.ts', { observeStopProof: true });
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-stop-every-'));
  holds = holdsUnder(root);
  mkdirSync(batchBarrier());
});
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

/** Questions in the proof's Q&A log: deal scale, so Draft All runs a long batch with its workers. */
const QUESTIONS = 2000;
/** Draft All's workers (src/app/actions/draftAll.ts): each holds its next draft once the first ones finished. */
const WORKERS = 4;

office('a deal is checked against its checklist', async () => {
  pc = profile(program.file, path.join(root, 'pc'), {
    ...holds.env, PUNCHLIST_PROOF_PENDING: batchBarrier(), PUNCHLIST_PROOF_PEER_LEFT: peerHandoff(),
    PUNCHLIST_PROOF_CHECK_WATCH: checkWatch(),
  });
  await startTeam(pc, root, writeDataRoom(root));
  const preview = done(await pc.json('import', 'items', '--preview', '--layer', 'broad', '--text', CHECKLIST));
  done(await pc.json('import', 'items', '--preview-handle', preview.preview));
  done(await pc.json('check', '--deal', '1'));
});

office('the deal receives the full Q&A log', async () => {
  const { file } = await qaWorkbook(root, QUESTIONS);
  const questions = done(await pc.json('import', 'questions', '--preview', '-f', file, '--deal', '1'));
  await approved(pc, 'import', 'questions', '-f', file, '--preview-id', questions.previewId, '--deal', '1');
  expect(done(await pc.json('questions', '--deal', '1')).total).toBe(QUESTIONS);
  await noFailures(pc);
});

office('an interrupted ask answers from what it found, and the next ask works', async () => {
  holds.hold('CHAT');
  const first = startCli(pc, program.file, holds.env, 'ask', '--message', 'What is the lock-up?', '--deal', '1');
  await modelHandoff('CHAT', 'asked');
  await killCli(first);
  await peerLeft('Chat');
  // Stop answers from what was found (docs/decisions.md): the turn in flight is let finish, not cut
  expect(holds.count('CHAT', 'ended')).toBe(0);
  holds.release('CHAT');
  const stopped = await until('the interrupted answer to be saved', async () => done(await pc.json('chats', '1',
    '--deal', '1')), (chat) => chat.messages[1]?.state !== 'answering');
  expect(stopped.messages[1]).toMatchObject({ state: 'done', research: { steps: [{ kind: 'stop' }] } });
  const again = done(await pc.json('ask', '--message', 'What is the lock-up now?', '--deal', '1'));
  expect(again.state).toBe('done');
  await noFailures(pc);
});

office('an interrupted check frees the deal for the next check and keeps its findings', async () => {
  holds.hold('CHECK');
  const first = startCli(pc, program.file, holds.env, 'check', '--deal', '1');
  await modelHandoff('CHECK', 'asked');
  await killCli(first);
  await modelHandoff('CHECK', 'ended');
  // the stopped check owned its round's reading: nothing in the background asks the model again (#2009)
  const asked = holds.count('CHECK', 'asked');
  const watches = completedWatches();
  await vi.waitFor(() => expect(completedWatches(), 'the round watcher ran again').toBeGreaterThan(watches),
    proofWait('the round watcher to run again'));
  expect(holds.count('CHECK', 'asked')).toBe(asked);
  holds.release('CHECK');
  expect(done(await pc.json('check', '--deal', '1'))).toMatchObject({ checklistItems: 3 });
  expect(done(await pc.json('findings', '--deal', '1')).items).toHaveLength(1);
  await noFailures(pc);
});

office('an interrupted brief frees the deal for the next brief', async () => {
  holds.hold('BRIEF');
  const first = startCli(pc, program.file, holds.env, 'brief', '--deal', '1');
  await modelHandoff('BRIEF', 'asked');
  await killCli(first);
  await modelHandoff('BRIEF', 'ended');
  holds.release('BRIEF');
  expect(done(await pc.json('brief', '--deal', '1')).paragraphs).toHaveLength(1);
  await noFailures(pc);
});

async function drafts() {
  const { rows } = await allPages(pc, (data) => data.items, 'questions', '--deal', '1');
  return rows as { id: string; draft?: { status: string } }[];
}

const completed = (row: Awaited<ReturnType<typeof drafts>>[number]) =>
  row.draft?.status === 'found' || row.draft?.status === 'none';

let found: Set<string>;
let allIds: Set<string>;
office('an interrupted Draft All keeps the drafts it finished', async () => {
  const finished = 37;
  holds.hold('DRAFT', finished);
  const waiting = await pc.json('draft', 'all', '--deal', '1');
  expect(waiting.code).toBe(3);
  const first = startCli(pc, program.file, holds.env, '--approve', waiting.body.data.receipt);
  // every worker holds its next draft, so the first drafts have all finished
  await modelHandoff('DRAFT', 'asked', WORKERS);
  await killCli(first);
  await modelHandoff('DRAFT', 'ended', WORKERS);
  holds.release('DRAFT');
  // a draft ends with a response found or none in the documents; the ones in flight ended, not failed as a service's
  const rows = await drafts();
  expect(rows.filter(completed)).toHaveLength(finished);
  expect(rows.filter((row) => row.draft?.status === 'failed')).toHaveLength(WORKERS);
  found = new Set(rows.filter((row) => row.draft?.status === 'found').map(({ id }) => id));
  allIds = new Set(rows.map(({ id }) => id));
  expect(found.size).toBe(finished);
  expect(allIds.size).toBe(QUESTIONS);
});

office('the next Draft All drafts only the rest', async () => {
  const before = await receiptSnapshot(pc.home);
  const barrier = batchBarrier();
  const waiting = await pc.json('draft', 'all', '--deal', '1');
  expect(waiting.code, waiting.stdout + waiting.stderr).toBe(3);
  writeFileSync(path.join(barrier, 'armed'), '');
  const started = performance.now();
  const observe = provePendingPublication(pc.home, barrier, before);
  const resume = pc.json('--approve', waiting.body.data.receipt);
  const [disk, result] = await Promise.allSettled([
    observe.finally(() => writeFileSync(path.join(barrier, 'release'), '')),
    resume,
  ]);
  if (disk.status === 'rejected' && result.status === 'rejected') {
    throw new AggregateError([disk.reason, result.reason], 'The resumed CLI batch and its disk proof both failed');
  }
  if (disk.status === 'rejected') throw disk.reason;
  if (result.status === 'rejected') throw result.reason;
  const redrafted = done(result.value).map(({ questionId }: { questionId: string }) => questionId);
  expect(redrafted.sort()).toEqual([...allIds].filter((id) => !found.has(id)).sort());
  expect(existsSync(path.join(barrier, 'continued'))).toBe(true);
  console.info(`Resumed ${redrafted.length} drafts on real disk in ${Math.round(performance.now() - started)} ms`);
});

office('every question has a completed draft and no stop was logged as a failure', async () => {
  expect((await drafts()).filter(completed)).toHaveLength(QUESTIONS);
  await noFailures(pc);
});

office('an interrupted look for new documents leaves the look running, and it reads the new document', async () => {
  holds.hold('AFFECTS');
  put(path.join(root, 'vdr'), '02 Legal/Side letter.pdf', pdf('side letter lock-up 1.25x', 2));
  const first = startCli(pc, program.file, holds.env, 'scan', 'docs', '--deal', '1');
  // A watcher can start the shared look before this CLI reaches the host.
  await vi.waitFor(() => {
    expect(peerEvents(), 'the scan caller joined the shared look').toContain('LookForNewDocuments:joined');
    expect(holds.count('AFFECTS', 'asked'), 'the look reached the model').toBeGreaterThan(0);
  }, proofWait('the scan caller to join and the look to reach the model'));
  await killCli(first);
  // the look is the deal's own work, shared by every caller, so a caller's stop leaves its model call running (#2009)
  await peerLeft('LookForNewDocuments');
  expect(holds.count('AFFECTS', 'ended')).toBe(0);
  holds.release('AFFECTS');
  await until('the new document to be read', () => pc.json('status', '--deal', '1'),
    (status) => status.body?.data?.indexing?.files === 4);
  expect(done(await pc.json('scan', 'docs', '--deal', '1'))).toEqual({ outcome: 'same' });
  await noFailures(pc);
});

office('stop host completes after the interrupted commands', async () => {
  expect(done(await pc.json('stop', 'host'))).toEqual({ host: 'stopped' });
  await proveFinishedOnDisk(pc.home, allIds);
  const restarted = await drafts();
  expect(restarted.filter(completed).map(({ id }) => id).sort()).toEqual([...allIds].sort());
  await noFailures(pc);
  expect(done(await pc.json('stop', 'host'))).toEqual({ host: 'stopped' });
});
