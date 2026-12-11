// @vitest-environment node
// The proof (#2009), commands that are interrupted: for each long command, its model call is held, the person closes
// the command's terminal, and then the deal is free for the same command, finished work is kept, the failure log
// holds no stop, and `stop host` completes.
import { processDeadlines } from '../setup/processDeadlines';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi, assert } from 'vitest';
import { buildProofProgram, profile, proofWait, stopHostsUnder, until } from '../cli/proof/program';
import { pdf, put } from '../e2e/kit';
import { allPages, approved, done, readPageRange, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { qaWorkbook } from '../cli/proof/workbook';
import {
  holdsUnder, killCli, noFailures, startCli, type Holds, killHost, liveHostPids, privateJournal,
} from './cliProofStopKit';
import { proveFinishedOnDisk, provePendingPublication, receiptSnapshot } from './cliProofResumeDisk';
import { control } from '../../src/control';
import type { Operation } from '../../src/domain/model';
import { journalRecords } from '../adapters/journalFixtures';
import { processTimeout } from './hostLifecycleHarness';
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
}, processTimeout);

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
  // #2175: The next batch includes the interrupted requests, but does not redo found drafts.
  const expectedIds = new Set(rows.map(({ id }) => id).filter((id) => !foundAtKill.has(id)));
  expect(submittedIds.size).toBe(submitted.length);
  expect(submittedIds).toEqual(expectedIds);
  expect(resultIds.every((id) => submittedIds.has(id))).toBe(true);
  expect(resultIds).toEqual(expect.arrayContaining(noneAtKill));
  expect(resultIds).toEqual(expect.arrayContaining([...inFlightAtKill]));
  expect(finishedIds(resumedRows).sort()).toEqual(rows.map(({ id }) => id).sort());
}

describe('built CLI resumes Draft All after journal-writing host death', { concurrent: false, shuffle: false }, () => {
  let fixture: Awaited<ReturnType<typeof startHostDeathTeam>>;
  let trace: string;
  let rows: DraftRow[];
  let heldRows: DraftRow[];
  let pid: number;
  let traceOffset: number;
  let link: Awaited<ReturnType<typeof leaveUndoLink>>;
  let before: ReturnType<typeof journalRecords>;
  let resultIds: string[];
  const receipts = () => journalRecords(privateJournal(fixture.client));

  office('seeds the deal-scale workbook and captures the Undo receipt pair', async () => {
    const dirname = path.join(root, 'host-death');
    trace = path.join(dirname, 'draft-submissions.jsonl');
    fixture = await startHostDeathTeam(dirname, trace);
    rows = await draftRows(fixture.client);
    expect(rows).toHaveLength(QUESTIONS);
    link = await leaveUndoLink(fixture.client, rows[0].id);
    before = receipts();
    expect(before[link.original].data).toMatchObject({ undoneBy: link.inverse });
  });

  office('kills the journal writer after 37 drafts finish and its four workers are held', async () => {
    const { client, gates, env } = fixture;
    gates.hold('DRAFT', 37);
    const waiting = await client.json('draft', 'all', '--deal', '1');
    expect(waiting.code).toBe(3);
    const running = startCli(client, program.file, env, '--approve', waiting.body.data.receipt);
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
  });

  office('reopens the exact receipts and resumes the unfinished Draft All work', async () => {
    const { client } = fixture;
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
    resultIds = result.data.map(({ questionId }: { questionId: string }) => questionId);
  });

  office('checks every submitted draft and the original import receipt', async () => {
    const resumedRows = await draftRows(fixture.client);
    expectResumedDrafts(rows, heldRows, readFileSync(trace).subarray(traceOffset), resultIds, resumedRows);
    const imported = Object.entries(before)
      .find(([, receipt]) => (receipt.data as Operation).command === 'ImportQuestions');
    assert(imported, 'expected an ImportQuestions receipt before Draft All');
    const [importId, importReceipt] = imported;
    expect(receipts()[importId]).toEqual(importReceipt);
  });

  const pages = Math.ceil(QUESTIONS / control.limits.searchPage);
  const pagesPerStage = 8;
  const ranges = Array.from({ length: Math.ceil(pages / pagesPerStage) }, (_, index) => {
    const first = index * pagesPerStage + 1;
    return { first, last: Math.min(first + pagesPerStage - 1, pages) };
  });
  for (const { first, last } of ranges) {
    office(`the recovered import still recognizes unchanged questions on pages ${first}–${last}`, async () => {
      const { client, file } = fixture;
      const command = ['import', 'questions', '--preview', '-f', file, '--deal', '1'];
      if (first === 1) {
        expect(done(await client.json(...command, '--page', '1')).pages).toBe(pages);
      }
      const duplicate = await readPageRange(client, first, last, (page) => page.items, ...command);
      const count = Math.min(last * control.limits.searchPage, QUESTIONS) - (first - 1) * control.limits.searchPage;
      expect(duplicate.map(({ outcome }) => outcome)).toEqual(Array<string>(count).fill('unchanged'));
    });
  }
});
