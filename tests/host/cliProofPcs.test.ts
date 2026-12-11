// @vitest-environment node
// The proof (#1739), two PCs: records edited on both sides meet in the shared folder, and a person settles them.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { waitedTestTimeout } from '../deadlines';
import { hasHostOffice } from './hostWorkData';
import { buildProofProgram, profile, stopHostsUnder, until } from '../cli/proof/program';
import { allPages, approved, done, startTeam, writeDataRoom } from '../cli/proof/team';
import { qaWorkbook } from '../cli/proof/workbook';
import { processTimeout } from './hostLifecycleHarness';

const office = test.skipIf(!hasHostOffice);
let program: { dir: string; file: string };
let root: string;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-pcs-'));
}, processTimeout * 3);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, waitedTestTimeout);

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

office('120 questions edited on two PCs meet as conflicts, are settled, restored and renumbered', async () => {
  const a = profile(program.file, path.join(root, 'pc-a'));
  await startTeam(a, root, writeDataRoom(root));
  const { file } = await qaWorkbook(root, 120);
  const preview = done(await a.json('import', 'questions', '--preview', '-f', file, '--deal', '1'));
  await approved(a, 'import', 'questions', '-f', file, '--preview-id', preview.previewId, '--deal', '1');
  const sharedA = path.join(root, 'shared');
  const sharedB = path.join(root, 'shared-b');
  sync(sharedA, sharedB);
  const b = profile(program.file, path.join(root, 'pc-b'));
  expect((await b.run(['login'], 'sk-proof\n')).code).toBe(0);
  done(await b.json('team', '--folder', sharedB));
  await until('the deal to reach the second PC', () => b.json('deals'),
    (r) => r.body?.data?.items?.length > 0);
  const asked = (await allPages(b, (data) => data.items, 'questions', '--deal', '1')).rows as { id: string }[];
  expect(asked).toHaveLength(120);
  await inBatches([...asked.entries()], 4, async ([at, question]) => {
    const edits = await Promise.all([
      a.json('answer', 'questions', question.id, `A says ${at}`, '--deal', '1'),
      b.json('answer', 'questions', question.id, `B says ${at}`, '--deal', '1'),
    ]);
    edits.forEach(done);
  });
  sync(sharedA, sharedB);
  sync(sharedB, sharedA);
  const conflicts = await until('the two versions to be found', () => a.json('conflicts', '--deal', '1'),
    (r) => r.body?.data?.total > 0);
  expect(conflicts.body.data.total).toBe(asked.length);
  const all = await allPages(a, (data) => data.items, 'conflicts', '--deal', '1');
  expect(all.rows).toHaveLength(asked.length);
  expect(all.rows[0].versions).toHaveLength(2);
  // a person keeps one version of each; the other is kept in Deleted
  await inBatches(all.rows, 8, async (row) => {
    const keep = row.versions.find((version: { here?: boolean }) => version.here) ?? row.versions[0];
    await approved(a, 'resolve', 'conflicts', '--record-id', row.recordId, '--keep', keep.id, '--deal', '1');
  });
  expect(done(await a.json('conflicts', '--deal', '1')).total).toBe(0);
  const deleted = done(await a.json('deleted', '--deal', '1'));
  const lost = deleted.items.find((row: { superseded?: boolean }) => row.superseded);
  expect(lost).toBeDefined();
  done(await a.json('restore', 'versions', '--entry-id', lost.id, '--deal', '1'));

  // each PC adds a question while the other is away: both take the same next number
  done(await a.json('add', 'questions', '--text', 'Who is the lender agent?', '--deal', '1'));
  done(await b.json('add', 'questions', '--text', 'Who is the account bank?', '--deal', '1'));
  sync(sharedA, sharedB);
  sync(sharedB, sharedA);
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
}, processTimeout * 12);
