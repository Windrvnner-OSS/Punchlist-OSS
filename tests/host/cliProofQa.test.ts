// @vitest-environment node
// The proof at scale (#1739): a 2,376-question Q&A log through the built program, in every way a screen shows it.
import { processDeadlines } from '../setup/processDeadlines';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { hasHostOffice } from './hostWorkData';
import { buildProofProgram, profile, stopHostsUnder } from '../cli/proof/program';
import { approved, done, readPageRange, startTeam, writeDataRoom, type Pc } from '../cli/proof/team';
import { qaWorkbook } from '../cli/proof/workbook';
import { control } from '../../src/control';
import { processTimeout } from './hostLifecycleHarness';

const office = test.skipIf(!hasHostOffice);
let program: { dir: string; file: string };
let root: string;
let pc: Pc;
beforeAll(async () => {
  program = await buildProofProgram();
  mkdirSync('out', { recursive: true });
  root = mkdtempSync(path.resolve('out/cli-proof-qa-'));
}, processTimeout);
afterAll(async () => {
  await stopHostsUnder(root);
  rmSync(program.dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}, processTimeout);

const questionCount = 2376;
const pageSize = control.limits.searchPage;
const totalPages = Math.ceil(questionCount / pageSize);
// Each preview page reads the workbook again, so do not put all its conversions under one deadline.
const pagesPerTest = 8;
const pageStarts = Array.from({ length: Math.ceil(totalPages / pagesPerTest) },
  (_, offset) => 1 + offset * pagesPerTest);
const lastPage = (first: number) => Math.min(first + pagesPerTest - 1, totalPages);
const pageItems = (data: { items: any[] }) => data.items;

let questions: string[] = [];
let workbook: string;
let previewId: string;
let undoId: string;

office('a 2,376-question workbook is previewed', async () => {
  pc = profile(program.file, path.join(root, 'pc'), { PUNCHLIST_PROOF_UNHANDLED: path.join(root, 'unhandled.jsonl') });
  await startTeam(pc, root, writeDataRoom(root));
  const made = await qaWorkbook(root);
  workbook = made.file;
  questions = made.questions;
  expect(questions).toHaveLength(questionCount);

  const preview = done(await pc.json('import', 'questions', '--preview', '-f', workbook, '--deal', '1'));
  previewId = preview.previewId;
  expect(preview.pages).toBe(totalPages);
  expect(preview).toMatchObject({ created: questions.length, updated: 0, skipped: 0, total: questions.length });
}, processTimeout);

office.each(pageStarts)('preview rows are paged back starting at page %i', async (first) => {
  const rows = await readPageRange(pc, first, lastPage(first), pageItems,
    'import', 'questions', '--preview', '-f', workbook, '--deal', '1');
  const offset = (first - 1) * pageSize;
  const numbers = questions.slice(offset, lastPage(first) * pageSize).map((_, at) => offset + at + 1);
  expect(rows.map((row: { n: number }) => row.n)).toEqual(numbers);
}, processTimeout);

office('all 2,376 previewed questions are imported', async () => {
  const imported = await approved(pc, 'import', 'questions', '-f', workbook, '--preview-id', previewId,
    '--deal', '1');
  expect(imported.data).toMatchObject({ created: questions.length, updated: 0 });
  expect(imported.affected).toHaveLength(questions.length);
}, processTimeout);

const readIds = new Set<string>();
office.each(pageStarts)('imported questions are paged back starting at page %i', async (first) => {
  const last = lastPage(first);
  const rows: { id: string; text: string }[] = await readPageRange(
    pc, first, last, pageItems, 'questions', '--deal', '1',
  );
  expect(rows.map(({ text }) => text)).toEqual(questions.slice((first - 1) * pageSize, last * pageSize));
  for (const { id } of rows) readIds.add(id);
}, processTimeout);

office('the imported questions have distinct IDs and can be filtered by sender', async () => {
  expect(readIds.size).toBe(questions.length);
  const first = done(await pc.json('questions', '--deal', '1'));
  expect(first.pages).toBe(totalPages);
  expect(first.counts).toMatchObject({ all: questions.length, open: questions.length });
  expect(first.askers).toEqual([{ name: 'Buyer counsel', count: 1188 }, { name: 'Lender', count: 1188 }]);
  const lender = done(await pc.json('questions', '--from', 'Lender', '--deal', '1'));
  expect(lender.total).toBe(questions.length / 2);
}, processTimeout);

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
}, processTimeout);

office('a workbook is read by sheet and range', async () => {
  const { file } = await qaWorkbook(root, 40);
  const attached = done(await pc.json('add', 'docs', '-f', file, '--deal', '1'));
  const sheet = done(await pc.json('read', 'sheets', '--doc', attached.doc, '--doc-id', attached.docId, '--sheet',
    'Q&A',
    '--rows', '{"first":1,"last":3}', '--columns', '{"first":1,"last":3}', '--deal', '1'));
  expect(sheet).toMatchObject({ sheet: 'Q&A', rowCount: 41, columnCount: 3 });
  expect(Object.keys(sheet)).toContain('cells');
}, processTimeout);

office('every imported row is previewed for undo', async () => {
  // the last import is previewed in full, then taken back
  const preview = done(await pc.json('undo', 'imports', '--preview', '--deal', '1'));
  expect(preview).toMatchObject({ removed: 2376, restored: 0 });
  undoId = preview.importId;
  expect(preview.pages).toBe(totalPages);
}, processTimeout);

office.each(pageStarts)('undo preview rows are paged back starting at page %i', async (first) => {
  const last = lastPage(first);
  const rows = await readPageRange(pc, first, last, pageItems, 'undo', 'imports', '--preview', '--deal', '1');
  expect(rows).toHaveLength(Math.min(last * pageSize, questionCount) - (first - 1) * pageSize);
}, processTimeout);

office('undo takes back the full import and keeps the separate question', async () => {
  await approved(pc, 'undo', 'imports', '--import-id', undoId, '--deal', '1');
  expect(done(await pc.json('questions', '--deal', '1')).counts.all).toBe(1);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
