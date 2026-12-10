// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExportFindings } from '../../src/app/actions/exportFindings';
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
import { CreateFinding, ReviewFinding } from '../../src/app/commands/findings';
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
  if (!file.ok) throw new Error(file.error.message);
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
    const rows = Array.from({ length: 2376 }, (_, index) => ({
      n: index + 1, text: `Question ${index + 1}`, askedBy: senders[index % senders.length],
      received: '', workstream: '', priority: '', response: '', respondedBy: '', responded: '', status: '',
    } as const));
    expect((await store.dispatch(ImportQuestions, { dealId, rows })).ok).toBe(true);
    const wanted = dealQuestions(store.get(), dealId).filter((record) => record.askedBy === 'Lénder A');
    const to = path.join(root, `questions.${ext}`);
    expect(await ExportQuestions.run(store, { dealId, to, from: 'LENDER A' })).toEqual(ok({
      path: to, rows: 396, ids: wanted.map((record) => record.id), cutCells: [],
    }));
    expect((await workbook(codec, to)).rows.map((row) => row[4])).toEqual(wanted.map((record) => record.text));
    expect(wanted.at(-1)?.text).toBe('Question 2371');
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
    const rows = Array.from({ length: 2376 }, (_, index) => ({
      n: index + 1, text: `Question ${index + 1}`, askedBy: index % 2 ? 'Lender A' : 'B',
      received: '', workstream: '', priority: '', response: '', respondedBy: '', responded: '', status: '',
    } as const));
    expect((await store.dispatch(ImportQuestions, { dealId, rows })).ok).toBe(true);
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

  testExport('reports the reviewed finding and its cut source cell without changing the record', async () => {
    const made = make({ fs: { writePath: writeFileAtPath } });
    const { store } = made;
    const codec = makeCodec();
    store.services.sheets = codec;
    const dealId = await emptyDeal(made);
    await store.dispatch(CreateFinding, { dealId, title: 'Unreviewed', workstream: 'Legal' });
    const sources = Array.from({ length: 900 }, (_, index) => ({
      doc: `Lease agreement for site ${index} - executed copy.pdf`, loc: '', docId: `doc_${index}`,
    }));
    const created = await store.dispatch(CreateFinding, { dealId, title: 'Reviewed', workstream: 'Legal', sources });
    expect(created.ok).toBe(true);
    const id = Object.values(store.get().findings).find((finding) => finding.title === 'Reviewed')!.id;
    expect((await store.dispatch(ReviewFinding, { dealId, findingId: id, reviewed: true })).ok).toBe(true);
    const before = store.get().findings[id];
    const to = path.join(root, `findings.${ext}`);
    expect(await ExportFindings.run(store, { dealId, to, reviewed: 'yes' })).toEqual(ok({
      path: to, rows: 1, ids: [id], cutCells: [{ id, column: 'Sources' }],
    }));
    const file = await workbook(codec, to);
    expect(file.rows.map((row) => row[0])).toEqual(['Reviewed']);
    expect(file.rows[0][file.columns.indexOf('Sources')]).toHaveLength(32767);
    expect(store.get().findings[id]).toEqual(before);
    expect(before.sources).toEqual(sources);
  });
});

const publicExports = ['ExportQuestions', 'ExportFindings', 'MakeDealMemo'];
it.each(publicExports)('admits %s in the hosted catalog', (name) => {
  expect(hostedPolicy(name)).toMatchObject({ disposition: 'public', reference: 'dealId' });
});

it.each([
  ['export questions', 'ExportQuestions'], ['export question', 'ExportQuestions'],
  ['export findings', 'ExportFindings'], ['export finding', 'ExportFindings'],
  ['memo', 'MakeDealMemo'],
])('the typed name `%s` runs %s', (spelling, entry) => {
  const named = TYPED_NAMES.find(({ name, aliases }) => name === spelling || aliases.includes(spelling));
  expect(named && entryFor(named, { ids: 'none', flags: ['to'] })).toBe(entry);
});

it('omits departed evidence from a findings workbook without changing the stored citations', async () => {
  const source = { docId: 'missing', doc: 'Missing.pdf', loc: 'p. 1' };
  const made = make({
    fs: { writePath: writeFileAtPath },
    docs: {
      confirmPresent: async () => ({
        present: [], missing: [{ docId: source.docId, reason: 'Missing.pdf left this PC’s copy.' }],
      }),
    },
  });
  const { store } = made;
  const dealId = await emptyDeal(made);
  expect(await store.dispatch(CreateFinding, {
    dealId, title: 'Risk title', workstream: 'Legal', body: ['Evidence [^2]. [^1]'], sources: [source], origin: 'chat',
  })).toMatchObject({ ok: true });
  const to = path.join(root, 'present.csv');
  expect(await ExportFindings.run(store, { dealId, to })).toMatchObject({ ok: true });
  const output = JSON.stringify((await workbook(csvCodec, to)).rows);
  expect(output).toContain('Risk title');
  expect(output).toContain('Evidence [^2].');
  expect(output).not.toContain('[^1]');
  expect(output).not.toContain('Missing.pdf');
  expect(Object.values(store.get().findings)[0].sources).toEqual([source]);
});
