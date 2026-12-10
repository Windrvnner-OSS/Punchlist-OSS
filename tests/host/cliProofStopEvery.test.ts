// @vitest-environment node
// The proof (#2009), commands that are interrupted: for each long command, its model call is held, the person closes
// the command's terminal, and then the deal is free for the same command, finished work is kept, the failure log
// holds no stop, and `stop host` completes.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, assert, beforeAll, expect, test } from 'vitest';
import type { Operation } from '../../src/domain/model';
import { waitedTestTimeout } from '../deadlines';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { pdf, put } from '../e2e/kit';
import { allPages, approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { qaWorkbook } from '../cli/proof/workbook';
import { journalRecords } from '../adapters/journalFixtures';
import {
  killHost, liveHostPids, privateJournal, holdsUnder, killCli, noFailures, startCli, type Holds,
} from './cliProofStopKit';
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
  root = mkdtempSync(path.resolve('out/cli-proof-stop-every-'));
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

/** A shared check's watcher looks every `timings.roundWatch` (10 s): long enough for it to have looked again. */
const WATCH_TWICE_MS = 12_000;

/** Questions in the proof's Q&A log: deal scale, so Draft All runs a long batch with its workers. */
const QUESTIONS = 2000;
/** Draft All's workers (src/app/actions/draftAll.ts): each holds its next draft once the first ones finished. */
const WORKERS = 4;

office('a deal with a checklist, a check and a Q&A log', async () => {
  pc = profile(program.file, path.join(root, 'pc'), holds.env);
  await startTeam(pc, root, writeDataRoom(root));
  const preview = done(await pc.json('import', 'items', '--preview', '--layer', 'broad', '--text', CHECKLIST));
  done(await pc.json('import', 'items', '--preview-handle', preview.preview));
  done(await pc.json('check', '--deal', '1'));
  const { file } = await qaWorkbook(root, QUESTIONS);
  const questions = done(await pc.json('import', 'questions', '--preview', '-f', file, '--deal', '1'));
  await approved(pc, 'import', 'questions', '-f', file, '--preview-id', questions.previewId, '--deal', '1');
  expect(done(await pc.json('questions', '--deal', '1')).total).toBe(QUESTIONS);
  await noFailures(pc);
}, processTimeout * 6);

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
}, processTimeout * 2);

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
}, processTimeout * 2);

office('an interrupted brief frees the deal for the next brief', async () => {
  holds.hold('BRIEF');
  const first = startCli(pc, program.file, holds.env, 'brief', '--deal', '1');
  await holds.held('BRIEF');
  await killCli(first);
  await holds.ended('BRIEF');
  holds.release('BRIEF');
  expect(done(await pc.json('brief', '--deal', '1')).paragraphs).toHaveLength(1);
  await noFailures(pc);
}, processTimeout * 2);

/** The ids of the questions whose draft ended as `statuses` say. */
async function draftsThat(...statuses: string[]) {
  const { rows } = await allPages(pc, (data) => data.items, 'questions', '--deal', '1');
  return rows.filter((row: { draft?: { status: string } }) => statuses.includes(row.draft?.status ?? ''))
    .map((row: { id: string }) => row.id);
}

office('an interrupted Draft All keeps the drafts it finished, and the next one drafts only the rest', async () => {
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
  expect(await draftsThat('found', 'none')).toHaveLength(finished);
  expect(await draftsThat('failed')).toHaveLength(WORKERS);
  const found = await draftsThat('found');
  // the deal is free: the next Draft All runs, and drafts every question without a found response (#2009)
  const rest = await approved(pc, 'draft', 'all', '--deal', '1');
  const redrafted = rest.data.map((entry: { questionId: string }) => entry.questionId);
  expect(redrafted).toHaveLength(QUESTIONS - found.length);
  expect(redrafted.filter((id: string) => found.includes(id))).toEqual([]);
  expect(await draftsThat('found', 'none')).toHaveLength(QUESTIONS);
  await noFailures(pc);
}, processTimeout * 8);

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
}, processTimeout * 2);

office('stop host completes after the interrupted commands', async () => {
  expect(done(await pc.json('stop', 'host'))).toEqual({ host: 'stopped' });
}, processTimeout);

type DraftRow = { id: string; text: string; draft?: { status: string } };

async function draftRows(client: Pc): Promise<DraftRow[]> {
  return (await allPages(client, (data) => data.items, 'questions', '--deal', '1')).rows;
}

const finishedIds = (rows: DraftRow[]) => rows.filter(({ draft }) =>
  draft?.status === 'found' || draft?.status === 'none').map(({ id }) => id);

async function startHostDeathTeam(dirname: string, trace: string) {
  const gates = holdsUnder(dirname);
  const env = { ...gates.env, PUNCHLIST_PROOF_DRAFT_SUBMISSIONS: trace };
  const client = profile(program.file, path.join(dirname, 'pc'), env);
  await startTeam(client, dirname, writeDataRoom(dirname));
  const { file } = await qaWorkbook(dirname, QUESTIONS);
  const preview = done(await client.json('import', 'questions', '--preview', '-f', file, '--deal', '1'));
  await approved(client, 'import', 'questions', '-f', file, '--preview-id', preview.previewId, '--deal', '1');
  return { client, file, gates, env };
}

async function leaveUndoLink(client: Pc, questionId: string) {
  const edited = done(await client.json('edit', 'questions', '--question-id', questionId,
    '--field', 'priority', '--value', 'Low', '--deal', '1'));
  const inverse = done(await client.json('undo', edited.opId));
  return { original: edited.opId as string, inverse: inverse.opId as string };
}

function expectResumedDrafts(
  rows: DraftRow[], heldRows: DraftRow[], trace: Buffer, resultIds: string[], resumedRows: DraftRow[],
) {
  const foundAtKill = new Set(heldRows.filter(({ draft }) => draft?.status === 'found').map(({ id }) => id));
  const noneAtKill = heldRows.filter(({ draft }) => draft?.status === 'none').map(({ id }) => id);
  const inFlightAtKill = new Set(heldRows.filter(({ draft }) => draft?.status === 'pending').map(({ id }) => id));
  expect(inFlightAtKill.size).toBe(WORKERS);
  const idOf = new Map(rows.map(({ id, text }) => [text, id]));
  const submitted = trace.toString('utf8').trim().split('\n').map((line) => idOf.get(JSON.parse(line)));
  const submittedIds = new Set(submitted);
  // In-flight drafts stay pending after host death (#2175) and are not submitted again.
  const expectedIds = new Set(rows.map(({ id }) => id).filter((id) => !foundAtKill.has(id) && !inFlightAtKill.has(id)));
  expect(submittedIds.size).toBe(submitted.length);
  expect(submittedIds).toEqual(expectedIds);
  expect(resultIds.every((id) => submittedIds.has(id))).toBe(true);
  expect(resultIds).toEqual(expect.arrayContaining(noneAtKill));
  expect(resumedRows.map(({ id }) => id)).toEqual(expect.arrayContaining([...inFlightAtKill]));
  const expectedFinished = rows.map(({ id }) => id).filter((id) => !inFlightAtKill.has(id));
  expect(finishedIds(resumedRows).sort()).toEqual(expectedFinished.sort());
}

office('built CLI resumes Draft All after journal-writing host death', async () => {
  const dirname = path.join(root, 'host-death');
  const trace = path.join(dirname, 'draft-submissions.jsonl');
  const { client, file, gates, env } = await startHostDeathTeam(dirname, trace);
  const rows = await draftRows(client);
  expect(rows).toHaveLength(QUESTIONS);
  const link = await leaveUndoLink(client, rows[0].id);
  const receipts = () => journalRecords(privateJournal(client));
  const before = receipts();
  expect(before[link.original].data).toMatchObject({ undoneBy: link.inverse });
  gates.hold('DRAFT', 37);
  const waiting = await client.json('draft', 'all', '--deal', '1');
  expect(waiting.code).toBe(3);
  const running = startCli(client, program.file, env, '--approve', waiting.body.data.receipt);
  let heldRows: DraftRow[];
  let pid: number;
  let traceOffset: number;
  try {
    await gates.held('DRAFT', WORKERS);
    heldRows = await draftRows(client);
    expect(finishedIds(heldRows)).toHaveLength(37);
    [pid] = liveHostPids(client);
    expect(liveHostPids(client)).toEqual([pid]);
    expect(pid).not.toBe(running.child.pid);
    await killHost(pid);
    traceOffset = readFileSync(trace).length;
  } finally {
    gates.release('DRAFT');
    await killCli(running);
  }

  const login = await client.run(['login'], 'sk-proof\n');
  expect(login.code, login.stdout + login.stderr).toBe(0);
  const resumed = await Promise.all([client.json('status', '--deal', '1'), client.json('status', '--deal', '1')]);
  resumed.forEach(done);
  const replacement = liveHostPids(client);
  expect(replacement).toHaveLength(1);
  expect(replacement[0]).not.toBe(pid);
  expect(receipts()).toMatchObject(before);
  expect((await client.json('undo', link.original)).body.error?.message).toMatch(/already undone/i);
  const result = await approved(client, 'draft', 'all', '--deal', '1');
  const resumedRows = await draftRows(client);
  const resultIds = result.data.map(({ questionId }: { questionId: string }) => questionId);
  expectResumedDrafts(rows, heldRows, readFileSync(trace).subarray(traceOffset), resultIds, resumedRows);
  const imported = Object.entries(before)
    .find(([, receipt]) => (receipt.data as Operation).command === 'ImportQuestions');
  assert(imported, 'expected an ImportQuestions receipt before Draft All');
  const [importId, importReceipt] = imported;
  expect(receipts()[importId]).toEqual(importReceipt);
  const duplicate = await allPages(client, (page) => page.items, 'import', 'questions', '--preview', '-f', file,
    '--deal', '1');
  expect(duplicate.rows.map(({ outcome }) => outcome)).toEqual(Array.from({ length: QUESTIONS }, () => 'unchanged'));
}, processTimeout * 12);
