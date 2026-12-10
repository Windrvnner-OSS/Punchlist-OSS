// @vitest-environment node
// The proof (#1739), two PCs: records edited on both sides meet in the shared folder, and a person settles them.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { hasHostOffice } from './hostWorkData';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { allPages, approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { qaWorkbook } from '../cli/proof/workbook';
import { processTimeout } from './hostLifecycleHarness';

const office = test.skipIf(!hasHostOffice);
let program: { dir: string; file: string };
let root: string;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-pcs-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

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

const QUESTIONS = 120;
const batchSize = 10;
const batches = Array.from({ length: QUESTIONS / batchSize }, (_, index) => index * batchSize);
let a: Pc;
let b: Pc;
let asked: { id: string }[];
let clashes: { recordId: string; versions: { id: string; here?: boolean }[] }[];
const sharedA = () => path.join(root, 'shared');
const sharedB = () => path.join(root, 'shared-b');

function exchange() {
  sync(sharedA(), sharedB());
  sync(sharedB(), sharedA());
}

office('the Q&A log is imported and reaches the second PC', async () => {
  a = profile(program.file, path.join(root, 'pc-a'));
  await startTeam(a, root, writeDataRoom(root));
  const { file } = await qaWorkbook(root, QUESTIONS);
  const preview = done(await a.json('import', 'questions', '--preview', '-f', file, '--deal', '1'));
  await approved(a, 'import', 'questions', '-f', file, '--preview-id', preview.previewId, '--deal', '1');
  sync(sharedA(), sharedB());
  b = profile(program.file, path.join(root, 'pc-b'));
  expect((await b.run(['login'], 'sk-proof\n')).code).toBe(0);
  done(await b.json('team', '--folder', sharedB()));
  await until('the deal to reach the second PC', () => b.json('deals'),
    (r) => r.body?.data?.items?.length > 0);
  asked = (await allPages(b, (data) => data.items, 'questions', '--deal', '1')).rows;
  expect(asked).toHaveLength(QUESTIONS);
}, processTimeout);

office.each(batches)('both PCs edit the same question batch at offset %i', async (offset) => {
  const questions = asked.slice(offset, offset + batchSize);
  for (const [index, question] of questions.entries()) {
    const at = offset + index;
    const edits = await Promise.all([
      a.json('answer', 'questions', question.id, `A says ${at}`, '--deal', '1'),
      b.json('answer', 'questions', question.id, `B says ${at}`, '--deal', '1'),
    ]);
    edits.forEach(done);
  }
}, processTimeout);

office('both versions of all the edits meet as conflicts', async () => {
  exchange();
  const conflicts = await until('the two versions to be found', () => a.json('conflicts', '--deal', '1'),
    (r) => r.body?.data?.total === QUESTIONS);
  expect(conflicts.body.data.total).toBe(asked.length);
  clashes = (await allPages(a, (data) => data.items, 'conflicts', '--deal', '1')).rows;
  expect(clashes).toHaveLength(asked.length);
  for (const row of clashes) expect(row.versions).toHaveLength(2);
}, processTimeout);

office.each(batches)('a person settles the conflicts at offset %i', async (offset) => {
  for (const row of clashes.slice(offset, offset + batchSize)) {
    const keep = row.versions.find((version) => version.here) ?? row.versions[0];
    await approved(a, 'resolve', 'conflicts', '--record-id', row.recordId, '--keep', keep.id, '--deal', '1');
  }
}, processTimeout);

office('no conflict remains and the other version can be restored', async () => {
  expect(done(await a.json('conflicts', '--deal', '1')).total).toBe(0);
  const deleted = done(await a.json('deleted', '--deal', '1'));
  const lost = deleted.items.find((row: { superseded?: boolean }) => row.superseded);
  expect(lost).toBeDefined();
  done(await a.json('restore', 'versions', '--entry-id', lost.id, '--deal', '1'));
}, processTimeout);

office('two questions with the same number are renumbered', async () => {
  // each PC adds a question while the other is away: both take the same next number
  done(await a.json('add', 'questions', '--text', 'Who is the lender agent?', '--deal', '1'));
  done(await b.json('add', 'questions', '--text', 'Who is the account bank?', '--deal', '1'));
  exchange();
  const numbered = async () => (await allPages(a, (data) => data.items, 'questions', '--deal', '1')).rows;
  let twice: { n: number; id: string }[] = [];
  await until('the same number on two questions', async () => {
    const rows = await numbered();
    twice = rows.filter((row, at) => rows.some((other, to) => to !== at && other.n === row.n));
    return twice;
  }, (rows) => rows.length > 0);
  expect(twice).toHaveLength(2);
  done(await a.json('renumber', 'questions', '--question-id', twice[1].id, '--deal', '1'));
  const after = (await numbered()).map((row) => row.n);
  expect(new Set(after).size).toBe(after.length);
}, processTimeout);

vi.setConfig({ testTimeout: processTimeout, hookTimeout: processTimeout });
export const keepDefaultDeadlines = true;
