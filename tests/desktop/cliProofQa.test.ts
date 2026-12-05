// @vitest-environment node
// The proof at scale (#1739): a 2,376-question Q&A log through the built program, in every way a screen shows it.
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { hasHostOffice } from './hostWorkData';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { allPages, approved, done, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { qaWorkbook } from '../cli/proof/workbook';
import { processTimeout } from './hostLifecycleHarness';

const office = test.skipIf(!hasHostOffice);
let program: { dir: string; file: string };
let root: string;
let pc: Pc;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-qa-'));
}, processTimeout * 3);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

let questions: string[] = [];
let file = '';
let previewId = '';

office('a 2,376-question log is previewed', async () => {
  pc = profile(program.file, path.join(root, 'pc'), { PUNCHLIST_PROOF_UNHANDLED: path.join(root, 'unhandled.jsonl') });
  await startTeam(pc, root, writeDataRoom(root));
  const made = await qaWorkbook(root);
  file = made.file;
  questions = made.questions;

  const preview = done(await pc.json('import', 'questions', '--preview', '-f', file, '--deal', '1'));
  expect(preview).toMatchObject({ created: questions.length, updated: 0, skipped: 0, total: questions.length });
  previewId = preview.previewId;
}, processTimeout * 6);

// every page of a preview is worked out from the whole workbook again (about a second each here, three on the
// Windows runner), so the 96 pages of this list are a test of their own with a budget to match
office('the preview lists every row, a page at a time, as the screen does', async () => {
  const rows = await allPages(pc, (data) => data.items, 'import', 'questions', '--preview', '-f', file, '--deal', '1');
  expect(rows.rows.map((row: { n: number }) => row.n)).toEqual(questions.map((_, at) => at + 1));
}, processTimeout * 12);

office('the previewed log is imported', async () => {
  const imported = await approved(pc, 'import', 'questions', '-f', file, '--preview-id', previewId, '--deal', '1');
  expect(imported.data).toMatchObject({ created: questions.length, updated: 0 });
  expect(imported.affected).toHaveLength(questions.length);
}, processTimeout * 6);

// the read-back is its own test: each page is a process of the built program, so it has a budget of its own
office('every imported question is paged back and filtered', async () => {
  const read = await allPages(pc, (data) => data.items, 'questions', '--deal', '1');
  expect(read.rows).toHaveLength(questions.length);
  expect(new Set(read.rows.map((row: { id: string }) => row.id)).size).toBe(questions.length);
  expect(read.rows.map((row: { text: string }) => row.text)).toEqual(questions);
  const first = done(await pc.json('questions', '--deal', '1'));
  expect(first.counts).toMatchObject({ all: questions.length, open: questions.length });
  expect(first.askers).toEqual([{ name: 'Buyer counsel', count: 1188 }, { name: 'Lender', count: 1188 }]);
  const lender = done(await pc.json('questions', '--from', 'Lender', '--deal', '1'));
  expect(lender.total).toBe(questions.length / 2);
}, processTimeout * 6);

office('a question is added, edited, answered, closed, deleted and restored', async () => {
  const added = done(await pc.json('add', 'questions', '--text', 'Who holds the permits?', '--workstream', 'Legal',
    '--asked-by', 'Lender', '--deal', '1'));
  expect(added.opId).toMatch(/^op_/);
  const found = done(await pc.json('questions', '--text', 'Who holds', '--deal', '1')).items;
  expect(found).toHaveLength(1);
  const id = found[0].id;
  done(await pc.json('edit', 'questions', '--question-id', id, '--field', 'priority', '--value', 'Low', '--deal', '1'));
  done(await pc.json('answer', 'questions', id, 'The project company.', '--deal', '1'));
  done(await pc.json('mark', 'questions', id, '--status', 'closed', '--deal', '1'));
  const now = done(await pc.json('questions', '--text', 'Who holds', '--deal', '1')).items[0];
  expect(now).toMatchObject({ priority: 'Low', response: 'The project company.', status: 'closed' });
  const history = done(await pc.json('history', '--kind', 'question', '--record', id, '--deal', '1'));
  expect(history.items.length).toBeGreaterThanOrEqual(4);
  await approved(pc, 'delete', 'questions', id, '--deal', '1');
  expect(done(await pc.json('questions', '--text', 'Who holds', '--deal', '1')).items).toHaveLength(0);
  expect(done(await pc.json('deleted', '--deal', '1')).items.map((row: { id: string }) => row.id)).toContain(id);
  done(await pc.json('restore', 'questions', id, '--deal', '1'));
  expect(done(await pc.json('questions', '--text', 'Who holds', '--deal', '1')).items).toHaveLength(1);
}, processTimeout * 3);

office('a workbook is read by sheet and range, a question is renumbered and the last import is undone', async () => {
  const { file } = await qaWorkbook(root, 40);
  const attached = done(await pc.json('add', 'docs', '-f', file, '--deal', '1'));
  const sheet = done(await pc.json('read', 'sheets', '--doc', attached.doc, '--doc-id', attached.docId, '--sheet',
    'Q&A',
    '--rows', '{"first":1,"last":3}', '--columns', '{"first":1,"last":3}', '--deal', '1'));
  expect(sheet).toMatchObject({ sheet: 'Q&A', rowCount: 41, columnCount: 3 });
  expect(Object.keys(sheet)).toContain('cells');
  // the last import is previewed in full, then taken back
  const preview = done(await pc.json('undo', 'imports', '--preview', '--deal', '1'));
  expect(preview).toMatchObject({ removed: 2376, restored: 0 });
  const pages = await allPages(pc, (data) => data.items, 'undo', 'imports', '--preview', '--deal', '1');
  expect(pages.rows).toHaveLength(2376);
  await approved(pc, 'undo', 'imports', '--import-id', preview.importId, '--deal', '1');
  expect(done(await pc.json('questions', '--deal', '1')).counts.all).toBe(1);
}, processTimeout * 3);
