// @vitest-environment node
import { diligenceQuestions } from '../backend/dealList';
import { processDeadlines } from '../setup/processDeadlines';
import { expectOk } from '../expectOk';
import { chained } from '../../src/domain/errors';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExportQuestions } from '../../src/app/actions/exportQuestions';
import { dealQuestions } from '../../src/app/state';
import { hostedPolicy } from '../../src/app/catalogPolicy';
import { entryFor, TYPED_NAMES } from '../../src/app/typedNames';
import { csvCodec } from '../../src/adapters/spreadsheet';
import type { SpreadsheetCodec } from '../../src/ports';
import { hasOffice, soffice } from '../backend/officePrerequisites';
import { libreOfficeConverter } from '../../src/backend/convert';
import { writeFileAtPath } from '../../src/backend/exportFile';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { ok } from '../../src/domain/result';
import { emptyDeal, make } from './dealKit';
import { ImportQuestions } from '../../src/app/commands/importQuestions';
import { processTimeout } from '../deadlines';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-workbook-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const codecs = [
  { ext: 'csv', makeCodec: () => csvCodec, available: true },
  {
    ext: 'xlsx', available: hasOffice,
    makeCodec: () => libreOfficeSheets(libreOfficeConverter({ soffice, profile: path.join(root, 'office') })),
  },
];

async function workbook(codec: SpreadsheetCodec, to: string) {
  const file = await codec.read(fs.readFileSync(to), path.basename(to));
  if (!file.ok) throw chained(file.error.message, file.error);
  return file.value;
}

// Deal-scale workbooks written to real disk
describe.each(codecs)('$ext exports', { timeout: processTimeout }, ({ ext, makeCodec, available }) => {
  const testExport = it.skipIf(!available);
  testExport('writes every matching question through the last row of a deal-scale workbook', async () => {
    const made = make({ fs: { writePath: writeFileAtPath } });
    const { store } = made;
    const codec = makeCodec();
    store.services.sheets = codec;
    const dealId = await emptyDeal(made);
    const senders = ['Lénder A', 'LenderA', 'B', 'C', 'D', 'E'];
    const rows = diligenceQuestions().slice(0, 2_376).map((text, index) => ({
      n: index + 1, text, askedBy: senders[index % senders.length],
      received: '', workstream: '', priority: '', response: '', respondedBy: '', responded: '', status: '',
    } as const));
    expectOk(await store.dispatch(ImportQuestions, { dealId, rows }));
    const wanted = dealQuestions(store.get(), dealId).filter((record) => record.askedBy === 'Lénder A');
    const to = path.join(root, `questions.${ext}`);
    expect(await ExportQuestions.run(store, { dealId, to, from: 'LENDER A' })).toEqual(ok({
      path: to, rows: 396, ids: wanted.map((record) => record.id), cutCells: [],
    }));
    expect((await workbook(codec, to)).rows.map((row) => row[4])).toEqual(wanted.map((record) => record.text));
    expect(wanted.at(-1)).toMatchObject({ n: 2371, text: rows[2370].text });
    const none = path.join(root, `none.${ext}`);
    expect(await ExportQuestions.run(store, { dealId, to: none, from: 'Nobody' }))
      .toMatchObject({ ok: false, error: { message: 'Nothing to export' } });
    expect(fs.existsSync(none)).toBe(false);
  });

  testExport('exports one sender\'s questions to the last row with 101 questions in two versions', async () => {
    const made = make({ fs: { writePath: writeFileAtPath } });
    const { store } = made;
    const codec = makeCodec();
    store.services.sheets = codec;
    const dealId = await emptyDeal(made);
    const rows = diligenceQuestions().slice(0, 2_376).map((text, index) => ({
      n: index + 1, text, askedBy: index % 2 ? 'Lender A' : 'B',
      received: '', workstream: '', priority: '', response: '', respondedBy: '', responded: '', status: '',
    } as const));
    expectOk(await store.dispatch(ImportQuestions, { dealId, rows }));
    const questions = dealQuestions(store.get(), dealId);
    for (const row of questions.slice(0, 101)) {
      store.get().conflicts[row.id] = {
        id: row.id, dealId, kind: 'question', versions: [{ data: { ...row, status: 'closed' } }],
      } as never;
    }
    const wanted = questions.filter((row) => row.askedBy === 'Lender A');
    const to = path.join(root, `conflicted.${ext}`);
    const result = await ExportQuestions.run(store, { dealId, to, from: 'lender a', status: 'all' });
    expect(result).toMatchObject({ ok: true, value: { rows: 1188, ids: wanted.map((row) => row.id) } });
    expect((await workbook(codec, to)).rows.map((row) => row[4])).toEqual(wanted.map((row) => row.text));
    const closed = await ExportQuestions.run(store, { dealId, to: path.join(root, `closed.${ext}`), status: 'closed' });
    expect(closed).toMatchObject({ ok: true, value: { rows: 101 } });
  });

});

const publicExports = ['ExportQuestions', 'MakeDealMemo'];
it.each(publicExports)('admits %s in the hosted catalog', (name) => {
  expect(hostedPolicy(name)).toMatchObject({ disposition: 'public', reference: 'dealId' });
});

it.each([
  ['export questions', 'ExportQuestions'], ['export question', 'ExportQuestions'],
  ['memo', 'MakeDealMemo'],
])('the typed name `%s` runs %s', (spelling, entry) => {
  const named = TYPED_NAMES.find(({ name, aliases }) => name === spelling || aliases.includes(spelling));
  expect(named && entryFor(named, { ids: 'none', flags: ['to'] })).toBe(entry);
});

it.each(['export findings', 'export finding'])('does not offer the typed command `%s`', (spelling) => {
  expect(TYPED_NAMES.some(({ name, aliases }) => name === spelling || aliases.includes(spelling))).toBe(false);
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
