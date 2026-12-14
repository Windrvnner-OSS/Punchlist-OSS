// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { chained } from '../../src/domain/errors';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AcceptDraft, RequestDraft } from '../../src/app/commands/drafts';
import { SetResponse } from '../../src/app/commands/questions';
import { ApplyQaImport } from '../../src/app/actions/qaImport';
import { readFileAtPath } from '../adapters/readFileAtPath';
import { updateQaLog, keepImportedLog, logOf } from '../../src/app/qaLog';
import { readImportFile } from '../../src/app/transfer';
import { dealQuestions } from '../../src/app/state';
import type { Store } from '../../src/app/store';
import { libreOfficeConverter } from '../../src/backend/convert';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { type Mapping } from '../../src/domain/importExport';
import { fail, ok, rejected, type Result } from '../../src/domain/result';
import { exportDocument } from '../../src/domain/sheets';
import type { QaLogFiles } from '../../src/ports';
import { asideFixtureName } from '../backend/qaLogWorkingFiles';
import { hasOffice, soffice } from '../backend/officePrerequisites';
import { cachedWorkbook } from '../backend/workbookCache';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { recoveryApp, recoveryDeal } from './recoveryKit';

// The linked log is a real .xlsx made by LibreOffice: header mapping, retained edits and archive are the same for
// a workbook, and a CSV log is only ever saved as a new workbook (#2037).
const lo = libreOfficeConverter({ soffice, profile: fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-headers-lo-')) });
const workbook = cachedWorkbook(lo);
const codec = libreOfficeSheets(lo);
const test = it.skipIf(!hasOffice);
const folders: string[] = [];
const apps: ReturnType<typeof recoveryApp>[] = [];
const NUMBER = 'Number';
const QUESTION = 'Question';
const RESPONSE = 'Response';
const ORIGINAL = [NUMBER, QUESTION, RESPONSE];

function value<T>(result: Result<T>): T {
  if (!result.ok) throw chained(result.error.message, result.error);
  return result.value;
}

afterEach(async () => {
  for (const app of apps.splice(0)) {
    app.store.closing();
    await app.repo.close();
  }
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

async function linkedLog(columns: string[], rows: string[][], selected: Partial<Mapping> = {}) {
  const app = recoveryApp();
  apps.push(app);
  const { store } = app;
  const dealId = await recoveryDeal(app);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-log-columns-'));
  folders.push(folder);
  const name = 'Portfolio lender inquiries.xlsx';
  const file = path.join(folder, name);
  store.services.fs.readPath = readFileAtPath;
  store.services.sheets = codec;
  store.services.qaLogs = nodeQaLogs({ convert: lo });

  async function write(headings: string[], tableRows: string[][]) {
    const bytes = await workbook(exportDocument('Sheet1', [headings, ...tableRows]));
    fs.writeFileSync(file, bytes);
    return bytes.slice().buffer;
  }

  async function link(headings: string[], tableRows: string[][], picks: Partial<Mapping>) {
    await write(headings, tableRows);
    const table = value(await readImportFile(store, file));
    const mapping = { ...table.mapping, ...picks };
    value(await ApplyQaImport.run(store, { dealId, path: file, mapping }));
    value(await keepImportedLog(store, dealId, { ...table, path: file, mapping, make: true }));
  }

  await link(columns, rows, selected);
  const read = () => gridOf(file);
  return { store, dealId, folder, file, write, link, read };
}

/** every row of the workbook's only sheet, heading row first, whitespace kept, as the app reads it */
async function gridOf(at: string): Promise<string[][]> {
  const table = value(await codec.read(new Uint8Array(fs.readFileSync(at)), path.basename(at),
    { preserveWhitespace: true }));
  return [table.columns, ...table.rows];
}

function portfolio(count: number) {
  return portfolioQuestions().slice(0, count).map((question, index) => [String(index + 1), question, '']);
}

test('follows Response past an inserted Notes column in the linked log', async () => {
  const rows = portfolio(2_000);
  expect(rows).toHaveLength(2_000);
  const { store, dealId, write, read } = await linkedLog(ORIGINAL, rows);
  const pending = dealQuestions(store.get(), dealId).slice(0, 120);
  for (const question of pending) {
    const response = `The signed supporting record is in the diligence folder for item ${question.n}.`;
    value(await store.dispatch(SetResponse, { dealId, questionId: question.id, response }));
  }
  const moved = [NUMBER, QUESTION, 'Notes', RESPONSE];
  const withNotes = rows.map(([n, question], index) => [n, question, index < 120 ? '' : 'Confirm record location', '']);
  await write(moved, withNotes);
  expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { answered: 120 } });
  const expected = withNotes.map((row, index) => [...row.slice(0, 3),
    index < 120 ? `The signed supporting record is in the diligence folder for item ${index + 1}.` : '',
  ]);
  const written = await read();
  const misplaced = written.slice(1, 121).filter((row) => row[2]).length;
  expect(misplaced, 'answers written into Notes').toBe(0);
  expect(written).toEqual([moved, ...expected]);

  const shuffled = [RESPONSE, 'Notes', NUMBER, QUESTION];
  const theirs = expected.map(([n, question, note], index) => [
    index < 120 ? 'The final record is with lender counsel.' : '', note, n, question,
  ]);
  for (const question of pending) {
    const response = 'The signed copy has been filed with the independent engineer.';
    value(await store.dispatch(SetResponse, { dealId, questionId: question.id, response }));
  }
  await write(shuffled, theirs);
  expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { changed: 120 } });
  for (const { id } of pending) {
    expect(store.get().questions[id].response).toBe('The final record is with lender counsel.');
  }
  expect(await read()).toEqual([shuffled, ...theirs]);
}, processTimeout);

const unusable = ['removed', 'duplicated'] as const;
test.each(unusable)('leaves the file and archive alone when Response is %s', async (change) => {
  const rows = portfolio(2);
  const { store, dealId, file, folder, write } = await linkedLog(ORIGINAL, rows);
  const [question] = dealQuestions(store.get(), dealId);
  value(await store.dispatch(SetResponse, { dealId, questionId: question.id, response: 'Funding confirmed.' }));
  const headers = change === 'removed' ? [NUMBER, QUESTION, 'Notes'] : [...ORIGINAL, RESPONSE];
  await write(headers, rows);
  const original = fs.readFileSync(file);
  const last = logOf(store, dealId)?.last;
  expect(await updateQaLog(store, dealId)).toMatchObject({
    kind: 'failed', error: { kind: 'rejected', message: expect.stringContaining('log --adopt') },
  });
  expect(fs.readFileSync(file)).toEqual(original);
  expect(fs.existsSync(path.join(folder, '01. Archive'))).toBe(false);
  expect(logOf(store, dealId)?.last).toEqual(last);
}, processTimeout);

test('uses the new mapping after the same file is imported again', async () => {
  const [number, question] = portfolio(1)[0];
  const { store, dealId, write, link, read } = await linkedLog(ORIGINAL, [[number, question, '']]);
  const headings = [NUMBER, QUESTION, 'Notes', 'Reply from counsel'];
  const rows = [[number, question, 'Check the signed copy', '']];
  await write(headings, rows);
  expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'failed' });
  await link(headings, rows, { response: 3 });
  const item = dealQuestions(store.get(), dealId)[0];
  const response = 'The approved notice has been sent.';
  value(await store.dispatch(SetResponse, { dealId, questionId: item.id, response }));
  expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated' });
  expect(await read()).toEqual([headings, [number, question, 'Check the signed copy', response]]);
}, processTimeout);

test('follows a custom selected heading after it moves and an unused column becomes populated', async () => {
  const [number, question] = portfolio(1)[0];
  const custom = 'Confirmation from transaction counsel';
  const { store, dealId, write, read } = await linkedLog([NUMBER, '', QUESTION, custom], [
    [number, '', question, ''],
  ], { response: 2 });
  const item = dealQuestions(store.get(), dealId)[0];
  const response = 'The lender approved the covenant amendment.';
  value(await store.dispatch(SetResponse, { dealId, questionId: item.id, response }));
  const moved = [custom, '', QUESTION, NUMBER];
  await write(moved, [['', 'Check the latest version', question, number]]);
  expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated' });
  expect(await read()).toEqual([moved, [response, 'Check the latest version', question, number]]);
}, processTimeout);

test('keeps the explicitly selected duplicate heading at its position when an unnamed column gains data', async () => {
  const [number, question] = portfolio(1)[0];
  const headers = [NUMBER, QUESTION, '', RESPONSE, RESPONSE];
  const { store, dealId, write, read } = await linkedLog(headers, [[number, question, '', 'Other reply', '']],
    { response: 3 });
  const item = dealQuestions(store.get(), dealId)[0];
  const response = 'Sponsor supplied the final certificate.';
  value(await store.dispatch(SetResponse, { dealId, questionId: item.id, response }));
  const notes = 'Follow up at diligence meeting';
  await write(headers, [[number, question, notes, 'Other reply', '']]);
  expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated' });
  expect(await read()).toEqual([headers, [number, question, notes, 'Other reply', response]]);
}, processTimeout);

/** the text of every cell of a workbook, so a compressed file can be searched */
async function cellsOf(at: string): Promise<string> {
  return (await gridOf(at)).flat().join('\n');
}

async function expectRemap(store: Store, dealId: string, file: string, folder: string) {
  const original = fs.readFileSync(file);
  const log = structuredClone(logOf(store, dealId));
  expect(await updateQaLog(store, dealId)).toMatchObject({
    kind: 'failed', error: { kind: 'rejected', message: expect.stringContaining('log --adopt') },
  });
  expect(fs.readFileSync(file)).toEqual(original);
  expect(fs.existsSync(path.join(folder, '01. Archive'))).toBe(false);
  expect(logOf(store, dealId)).toEqual(log);
}

test('asks to remap when replacing an unnamed response column leaves the same headings and width', async () => {
  const rows = portfolio(2_000).map((row) => [...row, '']);
  expect(rows).toHaveLength(2_000);
  rows[0][2] = 'Previous lender reply';
  rows[0][3] = 'Check the certificate';
  const headers = [NUMBER, QUESTION, '', ''];
  const { store, dealId, file, folder, write } = await linkedLog(headers, rows, { response: 2 });
  for (const item of dealQuestions(store.get(), dealId).slice(1, 121)) {
    value(await store.dispatch(SetResponse, {
      dealId, questionId: item.id, response: 'The lenders signed the consent letter.',
    }));
  }
  await write(headers, rows.map(([number, question, , notes], index) => [
    number, question, notes, index === 0 ? 'Receipt filed' : '',
  ]));
  await expectRemap(store, dealId, file, folder);
}, processTimeout);

test('asks to remap before a copy of an old answer can redirect updates into an unnamed column', async () => {
  const rows = portfolio(2_000).map((row) => [...row, '']);
  expect(rows).toHaveLength(2_000);
  const previous = 'Lender counsel circulated the signed notice.';
  rows[0][2] = previous;
  rows[0][3] = previous;
  const headers = [NUMBER, QUESTION, '', ''];
  const { store, dealId, file, folder, write } = await linkedLog(headers, rows, { response: 2 });
  for (const item of dealQuestions(store.get(), dealId).slice(1, 121)) {
    value(await store.dispatch(SetResponse, {
      dealId, questionId: item.id, response: 'The lenders approved the revised notice.',
    }));
  }
  rows[0][2] = 'Counsel corrected the dates in the signed notice.';
  await write(headers, rows);
  await expectRemap(store, dealId, file, folder);
}, processTimeout);

async function saveKeptFixture(
  folder: string, file: string, rows: string[][], headings = ORIGINAL,
) {
  const base = fs.readFileSync(file);
  const name = path.basename(file);
  const archive = path.join(folder, '01. Archive');
  fs.mkdirSync(archive);
  fs.writeFileSync(path.join(archive, `${path.basename(name, '.xlsx')} 2026-11-17 1000.xlsx`), base);
  const kept = path.join(folder, asideFixtureName(name, { base }));
  fs.writeFileSync(kept, await workbook(exportDocument('Sheet1', [headings, ...rows])));
  const stat = fs.statSync;
  const age = vi.spyOn(fs, 'statSync').mockImplementation(((file: fs.PathLike, options?: never) => {
    const stats = stat(file, options);
    if (file === kept) stats.ctimeMs -= 120_000;
    return stats;
  }) as typeof fs.statSync);
  return { kept, stopAging: () => age.mockRestore() };
}

test('preserves a retained unnamed edit in the archive when its column cannot be lined up', async () => {
  const [first, second] = portfolio(2);
  const headers = [NUMBER, QUESTION, RESPONSE, '', ''];
  const previous = 'Lender counsel circulated the signed notice.';
  const retained = 'Sponsor confirmed the notice period.';
  const note = 'Check the certificate';
  const followUp = 'Ask counsel for the signed copy';
  const linked = [[first[0], first[1], previous, note, followUp], [...second, '', '']];
  const { store, dealId, folder, file, write, read } = await linkedLog(headers, linked, { response: 2 });
  const { stopAging } = await saveKeptFixture(folder, file, [
    linked[0], [second[0], second[1], '', retained, ''],
  ], headers);
  try {
    const moved = [[first[0], first[1], previous, followUp, note], [...second, '', '']];
    await write(headers, moved);
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { unmerged: 1 } });
    expect(await read()).toEqual([headers, ...moved]);
    const archive = path.join(folder, '01. Archive');
    const filed = fs.readdirSync(archive).find((name) => name.includes('saved meanwhile'));
    expect(await cellsOf(path.join(archive, filed!))).toContain(retained);
  } finally {
    stopAging();
  }
}, processTimeout);

test('reports a retained clear of an unnamed column alongside a merged named note', async () => {
  const [first] = portfolio(1);
  const headers = [NUMBER, QUESTION, RESPONSE, '', 'Notes'];
  const answer = 'The consent letter is with lender counsel.';
  const whitespace = ' \t ';
  const original = [first[0], first[1], answer, whitespace, ''];
  const { store, dealId, folder, file, read } = await linkedLog(headers, [original], { response: 2 });
  const note = 'Check the signed copy before filing';
  const { stopAging } = await saveKeptFixture(folder, file, [
    [first[0], first[1], answer, '', note],
  ], headers);
  try {
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { unmerged: 1 } });
    expect(await read()).toEqual([headers, [first[0], first[1], answer, whitespace, note]]);
  } finally {
    stopAging();
  }
}, processTimeout);

test('follows exact case-distinct headings when restoring retained responses', async () => {
  const headers = [...ORIGINAL, 'response'];
  const rows = portfolio(2_000).map((row) => [...row, '']);
  const { store, dealId, folder, file, write, read } = await linkedLog(headers, rows, { response: 2 });
  const answers = rows.map(([number, question], index) => [
    number, question, index < 120 ? 'Approved by transaction counsel.' : '', '',
  ]);
  const { stopAging } = await saveKeptFixture(folder, file, answers, headers);
  try {
    const swapped = [NUMBER, QUESTION, 'response', RESPONSE];
    await write(swapped, rows);
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated' });
    const saved = await read();
    const misplaced = saved.slice(1, 121).filter((row) => row[2]).length;
    expect(misplaced, 'retained edits written under lowercase response').toBe(0);
    expect(saved).toEqual([swapped, ...answers.map(([number, question, reply]) => [number, question, '', reply])]);
  } finally {
    stopAging();
  }
}, processTimeout);

test('resolves the columns again when a save with kept edits is refused and the file is reread', async () => {
  const [first, second] = portfolio(2);
  const { store, dealId, folder, file, write, read } = await linkedLog(ORIGINAL, [first, second]);
  const answer = 'The certified plans were delivered.';
  const quotation = 'Earlier answer: see clause [4].';
  const plain = quotation + '\n\n' + answer;
  const retained = 'Counsel approved the lease language.';
  const { kept, stopAging } = await saveKeptFixture(folder, file, [[first[0], first[1], retained], second]);
  try {
    const item = dealQuestions(store.get(), dealId)[1];
    const target = { dealId, questionId: item.id };
    store.services.ai.draft = async () => ok({
      status: 'found', quotation, text: answer + ' [^1]',
      sources: [{ doc: 'Plans.pdf', docId: 'plans', loc: 'p. 1' }],
    });
    await store.settled(value(await store.dispatch(RequestDraft, target)).opId);
    value(await store.dispatch(AcceptDraft, target));
    await write([NUMBER, 'Notes', QUESTION, RESPONSE], [first, second].map(([n, q]) => [n, '', q, '']));
    const files = store.services.qaLogs!;
    const saves: Parameters<QaLogFiles['save']>[0][] = [];
    const movedAgain = [RESPONSE, NUMBER, QUESTION, 'Notes'];
    store.services.fs.readPath = readFileAtPath;
    store.services.qaLogs = { ...files, async save(request) {
      saves.push(request);
      if (saves.length !== 1) return files.save(request);
      await write(movedAgain, [first, second].map(([n, q]) => ['', n, q, 'Keep these notes']));
      return fail(rejected('The kept steps were refused'));
    } };
    expect(await updateQaLog(store, dealId)).toMatchObject({ kind: 'updated', counts: { unmerged: 1 } });
    expect(saves[0].steps).toEqual(expect.arrayContaining([{ kind: 'cell', row: 1, col: 3, value: retained }]));
    expect(saves[1].steps).toEqual([{ kind: 'cell', row: 2, col: 0, value: plain }]);
    expect(await read()).toEqual([movedAgain, ['', first[0], first[1], 'Keep these notes'],
      [plain, second[0], second[1], 'Keep these notes']]);
    expect(await cellsOf(kept)).toContain(retained);
    const archive = path.join(folder, '01. Archive');
    const filed = fs.readdirSync(archive).find((name) => name.includes('saved meanwhile'));
    expect(await cellsOf(path.join(archive, filed!))).toContain(retained);
  } finally {
    stopAging();
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
