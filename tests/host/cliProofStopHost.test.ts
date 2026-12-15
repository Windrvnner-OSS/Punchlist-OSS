// @vitest-environment node
// The proof (#2009), `stop host` while commands still wait on the model with their callers connected: the host stops
// promptly, each command ends, the work finished before the stop is kept, and nothing is logged as the service failing.
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { allPages, approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { qaWorkbook } from '../cli/proof/workbook';
import { holdsUnder, noFailures, startCli, type Holds } from './cliProofStopKit';
import { HOST_STOPPING } from '../../src/backend/compose';
import { processTimeout } from './hostLifecycleHarness';
import { draftProofTimeout } from '../deadlines';
import { hasHostOffice } from './hostWorkData';

const office = test.skipIf(!hasHostOffice);
let program: Awaited<ReturnType<typeof buildProofProgram>>;
let root: string;
let pc: Pc;
let holds: Holds;
beforeAll(async () => {
  program = await buildProofProgram('tests/cli/proof/standInStopEvery.ts', {
    observeStopProof: true, proofPageSize: questions.length,
  });
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-stop-host-'));
  holds = holdsUnder(root);
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

const CHECKLIST = ['Section: Legal', 'The lock-up ratio is the same in the credit agreement and the term sheet',
  'The term sheet is signed'].join('\n');
const questions = portfolioQuestions();
/** The shipped job and provider concurrency caps (limits.modelAtOnce). */
const WORKERS = 4;
/**
 * How long `stop host` may take with calls held: far under a model call's own time limit (`timings.modelCall`, ten
 * minutes by default), so the stop cannot pass by waiting the held calls out.
 */
const STOP_DEADLINE_MS = 15_000;

/** `stop host` settles within the deadline, or the test fails at the deadline rather than at its own time limit. */
function withinDeadline<T>(stopping: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, refuse) => {
    timer = setTimeout(() => refuse(new Error(`stop host took over ${STOP_DEADLINE_MS} ms`)), STOP_DEADLINE_MS);
  });
  return Promise.race([stopping, late]).finally(() => clearTimeout(timer));
}

/** The ids of the questions whose draft ended as `statuses` say. */
async function draftsThat(...statuses: string[]) {
  const { rows } = await allPages(pc, (data) => data.items, 'questions', '--deal', '1');
  return rows.filter((row: { draft?: { status: string } }) => statuses.includes(row.draft?.status ?? ''))
    .map((row: { id: string }) => row.id);
}

office('the deal is checked and receives the Q&A log', async () => {
  expect(questions.length).toBeGreaterThanOrEqual(2_000);
  const { file } = await qaWorkbook(root, undefined, questions);
  pc = profile(program.file, path.join(root, 'pc'), {
    ...holds.env, PUNCHLIST_PROOF_CALL_ADMISSION: admissionLog(),
  });
  await startTeam(pc, root, writeDataRoom(root));
  const checklist = done(await pc.json('import', 'items', '--preview', '--layer', 'broad', '--text', CHECKLIST));
  done(await pc.json('import', 'items', '--preview-handle', checklist.preview));
  done(await pc.json('check', '--deal', '1'));
  // the restarted host pays what a ready deal still owes, so the lookup is done before the restart (#1739)
  done(await pc.json('look up', '--deal', '1'));
  const preview = done(await pc.json('import', 'questions', '--preview', '-f', file, '--deal', '1'));
  await approved(pc, 'import', 'questions', '-f', file, '--preview-id', preview.previewId, '--deal', '1');
  expect(done(await pc.json('questions', '--deal', '1')).total).toBe(questions.length);
}, processTimeout);

const finished = 20;
let found: string[];
const admissionLog = () => path.join(root, 'admission.txt');
const outputFile = () => path.join(root, 'out', 'memo.docx');

office('stop host ends Draft All, a memo, a brief and an ask waiting on the model', async () => {
  const out = path.join(root, 'out');
  mkdirSync(out);
  holds.hold('DRAFT', finished);
  const waiting = await pc.json('draft', 'all', '--deal', '1');
  expect(waiting.code).toBe(3);
  const batch = startCli(pc, program.file, holds.env, '--approve', waiting.body.data.receipt);
  // Fill all provider permits with running drafts, leaving the rest of the batch queued for job admission.
  await holds.held('DRAFT', WORKERS);
  await until('the first drafts to finish', () => draftsThat('found', 'none'), (ids) => ids.length === finished);
  expect(await draftsThat('pending')).toHaveLength(WORKERS);

  const admissionsBefore = readFileSync(admissionLog(), 'utf8').length;
  for (const kind of ['MEMO', 'BRIEF', 'CHAT'] as const) holds.hold(kind);
  const running = [
    startCli(pc, program.file, holds.env, 'memo', '--to', outputFile(), '--deal', '1'),
    startCli(pc, program.file, holds.env, 'brief', '--deal', '1'),
    startCli(pc, program.file, holds.env, 'ask', '--message', 'What is the lock-up?', '--deal', '1'),
    batch,
  ];
  await until('memo, brief and ask to reach provider admission',
    async () => readFileSync(admissionLog(), 'utf8').slice(admissionsBefore).split('\n'),
    (steps) => ['memo', 'dealBrief', 'answer'].every((step) => steps.includes(step)));

  // the callers stay connected while the host stops
  expect(done(await withinDeadline(pc.json('stop', 'host')))).toEqual({ host: 'stopped' });
  const [memo, brief, ask, drafting] = await Promise.all(running.map((started) => started.exited));
  // each command ends and says why: the batch with how each question ended, the others with the host's stop
  expect(drafting.code, drafting.out).toBe(0);
  expect(JSON.parse(memo.out).error.message).toBe('The deal memo stopped');
  expect(JSON.parse(brief.out).error).toMatchObject({ code: 'failed', message: HOST_STOPPING });
  expect(JSON.parse(ask.out).data.state).toBe('failed');
  // Running calls were cut and permit waiters never reached the provider.
  expect(holds.count('DRAFT', 'ended')).toBe(WORKERS);
  for (const kind of ['MEMO', 'BRIEF', 'CHAT'] as const) expect(holds.count(kind, 'asked'), kind).toBe(0);
  for (const kind of ['DRAFT', 'MEMO', 'BRIEF', 'CHAT'] as const) holds.release(kind);
}, processTimeout);

office('the restarted host keeps the finished work', async () => {
  // a new host has the drafts that finished, the question the ask sent, and no stop logged as a failure
  expect(await draftsThat('found', 'none')).toHaveLength(finished);
  found = await draftsThat('found');
  const [chat] = done(await pc.json('chats', '--deal', '1')).items;
  expect(chat.title).toBe('What is the lock-up?');
  await noFailures(pc);
}, processTimeout);

office('the restarted host can draft the remaining questions', async () => {
  // a pasted key stays in the host's memory (docs/decisions.md), so the new host is signed in again
  expect((await pc.run(['login'], 'sk-proof\n')).code).toBe(0);
  const rest = await approved(pc, 'draft', 'all', '--deal', '1');
  // the deal is free: Draft All drafts every question without a found response, the ended ones among them
  expect(rest.data).toHaveLength(questions.length - found.length);
}, draftProofTimeout);

office('the restarted host can write a new memo and brief and then stop', async () => {
  done(await pc.json('memo', '--to', outputFile(), '--deal', '1'));
  done(await pc.json('brief', '--deal', '1'));
  expect(done(await pc.json('stop', 'host'))).toEqual({ host: 'stopped' });
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
