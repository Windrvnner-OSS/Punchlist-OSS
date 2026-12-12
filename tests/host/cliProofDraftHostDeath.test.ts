// @vitest-environment node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { assert, expect, test, vi } from 'vitest';
import type { Operation } from '../../src/domain/model';
import { journalRecords } from '../adapters/journalFixtures';
import { allPages, approved, done, type Pc } from '../cli/proof/team';
import {
  draftRows, finishedIds, idsWithStatus, QUESTIONS, startDraftTeam, stopProof, WORKERS, type DraftRow,
} from './cliProofDraftResumeKit';
import { killHost, liveHostPids, privateJournal, killCli, startCli } from './cliProofStopKit';
import { processDeadlines } from '../setup/processDeadlines';
import { draftProofTimeout } from '../deadlines';
import { hasHostOffice } from './hostWorkData';

const fixture = stopProof('draft-host-death', QUESTIONS);

async function leaveUndoLink(client: Pc, questionId: string) {
  const edited = done(await client.json('edit', 'questions', '--question-id', questionId,
    '--field', 'priority', '--value', 'Low', '--deal', '1'));
  const inverse = done(await client.json('undo', edited.opId));
  return { original: edited.opId as string, inverse: inverse.opId as string };
}

function expectResumedDrafts(
  rows: DraftRow[], heldRows: DraftRow[], trace: Buffer, resultIds: string[], resumedRows: DraftRow[],
) {
  const foundAtKill = new Set(idsWithStatus(heldRows, 'found'));
  const noneAtKill = idsWithStatus(heldRows, 'none');
  const inFlightAtKill = new Set(idsWithStatus(heldRows, 'pending'));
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

async function interruptDraftHost(
  { client, gates, env }: Awaited<ReturnType<typeof startDraftTeam>>, programFile: string, trace: string,
) {
  gates.hold('DRAFT', 37);
  const waiting = await client.json('draft', 'all', '--deal', '1');
  expect(waiting.code).toBe(3);
  const running = startCli(client, programFile, env, '--approve', waiting.body.data.receipt);
  try {
    await gates.held('DRAFT', WORKERS);
    const heldRows = await draftRows(client);
    expect(finishedIds(heldRows)).toHaveLength(37);
    const [pid] = liveHostPids(client);
    expect(liveHostPids(client)).toEqual([pid]);
    expect(pid).not.toBe(running.child.pid);
    await killHost(pid);
    return { heldRows, pid, traceOffset: readFileSync(trace).length };
  } finally {
    gates.release('DRAFT');
    await killCli(running);
  }
}

test.skipIf(!hasHostOffice)('built CLI resumes Draft All after journal-writing host death', async () => {
  const { program, root: dirname } = fixture;
  const trace = path.join(dirname, 'draft-submissions.jsonl');
  const team = await startDraftTeam(program, dirname, { trace });
  const { client, file } = team;
  const rows = await draftRows(client);
  expect(rows).toHaveLength(QUESTIONS);
  const link = await leaveUndoLink(client, rows[0].id);
  const receipts = () => journalRecords(privateJournal(client));
  const before = receipts();
  expect(before[link.original].data).toMatchObject({ undoneBy: link.inverse });
  const { heldRows, pid, traceOffset } = await interruptDraftHost(team, program.file, trace);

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
}, draftProofTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
