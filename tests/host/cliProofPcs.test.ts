// @vitest-environment node
// The proof (#1739), two PCs: records edited on both sides meet in the shared folder, and a person settles them.
import { processDeadlines } from '../setup/processDeadlines';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { hasHostOffice } from './hostWorkData';
import { buildProofProgram, profile, proofWait, stopHostsUnder } from '../cli/proof/program';
import { allPages, approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { qaWorkbook } from '../cli/proof/workbook';
import { processTimeout } from '../deadlines';
import { diligenceQuestions } from '../backend/dealList';
import { expectConflictAnswers, type Answer, type Clash } from '../cli/proof/conflictAnswers';

const office = test.skipIf(!hasHostOffice);
let program: { dir: string; file: string };
let root: string;
beforeAll(async () => {
  program = await buildProofProgram(undefined, { proofPageSize: QUESTIONS });
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-pcs-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

/** What a sync service does: each file the other side lacks, or holds shorter, is copied over. */
function sync(from: string, to: string) {
  for (const entry of readdirSync(from, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const source = path.join(entry.parentPath, entry.name);
    const target = path.join(to, path.relative(from, source));
    if (!existsSync(target) || statSync(target).size < statSync(source).size) {
      mkdirSync(path.dirname(target), { recursive: true });
      cpSync(source, target);
    }
  }
}

// Four question pairs or eight choices at once bound the load to eight CLI processes.
async function inBatches<T>(rows: T[], size: number, run: (row: T) => Promise<void>) {
  for (let start = 0; start < rows.length; start += size) {
    const batch = await Promise.allSettled(rows.slice(start, start + size).map(run));
    const failures = batch.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, 'A batch of CLI commands failed');
  }
}

const QUESTIONS = 2_000;
const CONFLICTS = 120;
const batchSize = 10;
const batches = Array.from({ length: CONFLICTS / batchSize }, (_, index) => index * batchSize);
let a: Pc;
let b: Pc;
let asked: { id: string; n: number; text: string }[];
let clashes: Clash[];
const authored = new Map<string, readonly [string, string]>();
type DeletedAnswer = { id: string; superseded: boolean; snapshot: Answer };
let deleted: DeletedAnswer[];
const sharedA = () => path.join(root, 'shared');
const sharedB = () => path.join(root, 'shared-b');

function exchange() {
  sync(sharedA(), sharedB());
  sync(sharedB(), sharedA());
}

office('the Q&A log is imported and reaches the second PC', async () => {
  const wording = diligenceQuestions();
  const { file, questions } = await qaWorkbook(root, QUESTIONS, wording);
  expect(questions).toHaveLength(QUESTIONS);
  a = profile(program.file, path.join(root, 'pc-a'));
  await startTeam(a, root, writeDataRoom(root));
  const preview = done(await a.json('import', 'questions', '--preview', '-f', file, '--deal', '1'));
  await approved(a, 'import', 'questions', '-f', file, '--preview-id', preview.previewId, '--deal', '1');
  sync(sharedA(), sharedB());
  b = profile(program.file, path.join(root, 'pc-b'));
  expect((await b.run(['login'], 'sk-proof\n')).code).toBe(0);
  done(await b.json('team', '--folder', sharedB()));
  await vi.waitFor(async () => {
    expect(done(await b.json('deals')).items, 'deals synced to the second PC').not.toHaveLength(0);
  }, proofWait('the deal to reach the second PC'));
  asked = (await allPages(b, (data) => data.items, 'questions', '--deal', '1')).rows;
  expect(asked).toHaveLength(QUESTIONS);
  expect(asked.map(({ n, text }) => [n, text])).toEqual(questions.map((text, index) => [index + 1, text]));
}, processTimeout);

office.each(batches)('both PCs edit the same question batch at offset %i', async (offset) => {
  await inBatches(asked.slice(offset, offset + batchSize), 4, async (question) => {
    const reference = `schedule 4, item ${question.n}`;
    const responses = [
      `Confirmed against the executed documents in ${reference}. No exceptions were noted.`,
      `Not yet confirmed. The executed copy for ${reference} is still with the counterparty for signature.`,
    ] as const;
    authored.set(question.id, responses);
    const edits = await Promise.all([
      a.json('answer', 'questions', question.id, responses[0], '--deal', '1'),
      b.json('answer', 'questions', question.id, responses[1], '--deal', '1'),
    ]);
    edits.forEach(done);
  });
}, processTimeout);

async function readClashes(): Promise<Clash[]> {
  return (await allPages(a, (data) => data.items, 'conflicts', '--deal', '1')).rows;
}

office('both authored responses meet as conflicts on the questions they belong to', async () => {
  exchange();
  await vi.waitFor(async () => {
    const result = done(await a.json('conflicts', '--deal', '1'));
    expect(result.total, 'conflicts synced to the first PC').toBe(CONFLICTS);
  }, proofWait('both authored responses to sync as conflicts'));
  expect(authored.size).toBe(CONFLICTS);
  clashes = await readClashes();
  expectConflictAnswers(clashes, authored);
}, processTimeout);

office.each(batches)('a person settles the conflicts at offset %i', async (offset) => {
  await inBatches(clashes.slice(offset, offset + batchSize), 8, async (row) => {
    const responses = authored.get(row.recordId)!;
    const keep = row.versions.find(({ data }) => data.response === responses[0])!;
    await approved(a, 'resolve', 'conflicts', '--record-id', row.recordId, '--keep', keep.id, '--deal', '1');
  });
}, processTimeout);

function expectAuthoredAnswers(rows: Answer[], side: 0 | 1) {
  const expected = [...authored].map(([id, responses]) => [id, responses[side]]);
  expect(rows.map(({ id, response }) => [id, response]).sort()).toEqual(expected.sort());
}

office('resolution keeps each chosen response and lists each displaced response under Deleted', async () => {
  expect(done(await a.json('conflicts', '--deal', '1')).total).toBe(0);
  const active: Answer[] = (await allPages(a, (data) => data.items, 'questions', '--deal', '1')).rows;
  expect(active).toHaveLength(QUESTIONS);
  expectAuthoredAnswers(active.filter(({ response }) => response !== ''), 0);
  const removed = await allPages(a, (data) => data.items, 'deleted', '--deal', '1');
  deleted = removed.rows;
  expect(deleted).toHaveLength(CONFLICTS);
  expect(deleted.every(({ superseded }) => superseded)).toBe(true);
  expectAuthoredAnswers(deleted.map(({ snapshot }) => snapshot), 1);
}, processTimeout);

office.each(batches)('a person restores the displaced responses at offset %i', async (offset) => {
  for (const { id } of deleted.slice(offset, offset + batchSize)) {
    done(await a.json('restore', 'versions', '--entry-id', id, '--deal', '1'));
  }
}, processTimeout);

office('restoring each aside brings both original responses back beside each other', async () => {
  expectConflictAnswers(await readClashes(), authored);
  expect(done(await a.json('deleted', '--deal', '1')).total).toBe(0);
}, processTimeout);

office('two questions with the same number are renumbered', async () => {
  // each PC adds a question while the other is away: both take the same next number
  done(await a.json('add', 'questions', '--text', 'Who is the lender agent?', '--deal', '1'));
  done(await b.json('add', 'questions', '--text', 'Who is the account bank?', '--deal', '1'));
  exchange();
  const numbered = async () => (await allPages(a, (data) => data.items, 'questions', '--deal', '1')).rows;
  let twice: { n: number; id: string }[] = [];
  await vi.waitFor(async () => {
    const candidates = await Promise.all([
      a.json('questions', '--text', 'Who is the lender agent?', '--deal', '1'),
      a.json('questions', '--text', 'Who is the account bank?', '--deal', '1'),
    ]);
    twice = candidates.flatMap((result) => done(result).items);
    expect(new Set(twice.map(({ id }) => id)).size, 'the two newly synced questions').toBe(2);
    expect(twice[0].n, 'same number on two questions').toBe(twice[1].n);
  }, proofWait('the newly synced questions to share a number'));
  expect(twice).toHaveLength(2);
  done(await a.json('renumber', 'questions', '--question-id', twice[1].id, '--deal', '1'));
  const after = (await numbered()).map((row) => row.n);
  expect(after).toHaveLength(QUESTIONS + 2);
  expect(new Set(after).size).toBe(after.length);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
