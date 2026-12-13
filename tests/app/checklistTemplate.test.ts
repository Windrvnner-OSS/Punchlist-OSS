// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { processTimeout } from '../deadlines';
import { chained } from '../../src/domain/errors';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApplyChecklistImport, PreviewChecklistImport } from '../../src/app/actions/checklistImport';
import { BringInList } from '../../src/app/commands/checklist';
import { attachIntake } from '../../src/app/intakeFile';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { libreOfficeConverter } from '../../src/backend/convert';
import { writeFileAtPath } from '../../src/backend/exportFile';
import { libreOfficeSheets } from '../../src/backend/spreadsheets';
import { listId, type ListItem } from '../../src/domain/checklist';
import { EXCEL_CELL_MAX } from '../../src/domain/importExport';
import { hasOffice, soffice } from '../backend/officePrerequisites';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { callHosted } from '../host/hostedCatalogCall';
import { make } from './dealKit';

const unmatched = <T extends { workstream?: string }>(items: T[]) => items.map(({ workstream: _, ...rest }) => rest);

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-checklist-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const layer = 'sector' as const;
const name = 'Solar';
const id = listId(layer, name);
const choices = { layer, name, askSame: false, askReword: false };
const codecs = [
  { ext: 'csv', available: true, codec: () => csvCodec },
  { ext: 'xlsx', available: hasOffice, codec: () => libreOfficeSheets(
    libreOfficeConverter({ soffice, profile: path.join(root, 'office') }),
  ) },
];

async function checklist(items: ListItem[]) {
  const { store } = make({ fs: { writePath: writeFileAtPath } });
  await store.boot();
  expect(await store.dispatch(BringInList, { list: { layer, name, items, file: '', fileDate: '' } }))
    .toMatchObject({ ok: true });
  return store;
}

function exportItems(store: Awaited<ReturnType<typeof checklist>>, to: string) {
  return callHosted(store, { name: 'ExportItems', input: { layer, name, to } });
}

type WorksheetPreview = Extract<Parameters<typeof PreviewChecklistImport.run>[1], { path: string }>;

function previewTemplate(store: Awaited<ReturnType<typeof checklist>>, input: WorksheetPreview) {
  const parsed = PreviewChecklistImport.input.parse(input);
  const bytes = new Uint8Array(fs.readFileSync(input.path));
  attachIntake(parsed, { name: path.basename(input.path), arrayBuffer: async () => bytes.buffer });
  return PreviewChecklistImport.runParsed(store, parsed);
}

describe.each(codecs)('$ext checklist templates', ({ ext, available, codec }) => {
  it.skipIf(!available)('round-trips 2,000 requests and 125 sections without a model read', async () => {
    const items: ListItem[] = portfolioQuestions().slice(0, 1999).map((text, index) => ({
      text: ` ${text}\tInclude schedules.\nInclude amendments.  `,
      section: index < 16 ? 'Legal' : index < 32 ? 'legal' : `Section ${Math.floor(index / 16)}`,
      ...(index % 2 ? { subsection: '  Agreements\t' } : {}),
      ...(index === 0 ? { was: 'Old wording' } : {}),
    }));
    items.push({ text: 'Ungrouped request' });
    const store = await checklist(items);
    const readList = vi.spyOn(store.services.ai, 'readList');
    store.services.sheets = codec();
    const to = path.join(root, `checklist.${ext}`);
    const exported = await exportItems(store, to);
    if (!exported.ok) throw chained(exported.error.message, exported.error);
    expect(exported.value).toMatchObject({ kind: 'action', data: { path: to, rows: 2000 } });
    const workbook = await store.services.sheets.read(fs.readFileSync(to), path.basename(to));
    if (!workbook.ok) throw chained(workbook.error.message, workbook.error);
    expect(workbook.value.columns).toEqual(['No.', 'Section', 'Subsection', 'Request']);
    expect(workbook.value.rows[15]).toEqual(['16', 'Legal', '  Agreements\t', items[15].text]);
    expect(workbook.value.rows.slice(16, 21)).toEqual(Array.from({ length: 5 }, () => ['', 'Legal', '', '']));
    expect(workbook.value.rows.at(-1)).toEqual(['2000', '', '', 'Ungrouped request']);
    const preview = await previewTemplate(store, { ...choices, path: to });
    if (!preview.ok) throw chained(preview.error.message, preview.error);
    expect(preview.value).toMatchObject({ skipped: 625, left: [] });
    expect(unmatched(preview.value.items)).toEqual(items);
    expect(readList).not.toHaveBeenCalled();
    expect(await ApplyChecklistImport.run(store, preview.value)).toMatchObject({ ok: true });
    expect(unmatched(store.get().firmList[id].items)).toEqual(items);
  }, processTimeout);
});

it('reads the three-column template, except when worksheet options are explicit', async () => {
  const store = await checklist([{ text: 'Held request' }]);
  const file = path.join(root, 'sample.csv');
  fs.writeFileSync(file, 'No.,Section,Request\n1,Legal,Lease\n2,,Insurance\n,Legal,\n');
  const readList = vi.spyOn(store.services.ai, 'readList');
  const input = { ...choices, path: file };
  expect(await previewTemplate(store, input)).toMatchObject({ ok: true, value: {
    items: [{ text: 'Lease', section: 'Legal' }, { text: 'Insurance' }], skipped: 1, left: [],
  } });
  expect(await previewTemplate(store, { ...input, columns: { item: 3, section: 2 } }))
    .toMatchObject({ ok: true, value: { items: [{ text: 'Lease', section: 'Legal' },
      { text: 'Insurance', section: 'Legal' }], left: [{ line: 4 }] } });
  expect(readList).not.toHaveBeenCalled();
  await previewTemplate(store, { ...input, headerRow: 1 });
  expect(readList).toHaveBeenCalledTimes(1);
  await previewTemplate(store, { ...input, sheet: 'Sheet1' });
  expect(readList).toHaveBeenCalledTimes(2);
  fs.writeFileSync(file, 'No.,Section,request\n1,Legal,Lease\n');
  expect(await previewTemplate(store, input)).toMatchObject({ ok: true });
  expect(readList).toHaveBeenCalledTimes(3);
}, processTimeout);

it.each(['text', 'section', 'subsection'] as const)('refuses an over-limit %s without writing', async (field) => {
  const store = await checklist([{ text: 'Lease', [field]: 'x'.repeat(EXCEL_CELL_MAX + 1) }]);
  const to = path.join(root, 'too-long.csv');
  const heading = { text: 'Request', section: 'Section', subsection: 'Subsection' }[field];
  expect(await exportItems(store, to)).toMatchObject({ ok: false, error: {
    message: expect.stringContaining(`Item 1 (${heading})`),
  } });
  expect(fs.existsSync(to)).toBe(false);
});

it('refuses to export a list in two versions', async () => {
  const store = await checklist([{ text: 'Lease' }]);
  store.get().conflicts[id] = { id, kind: 'firmList', versions: [{}, {}] } as never;
  const to = path.join(root, 'split.csv');
  expect(await exportItems(store, to)).toMatchObject({ ok: false, error: {
    message: 'The Solar list has two versions. Choose one first',
  } });
  expect(fs.existsSync(to)).toBe(false);
});

it('exports the three headings and pads only after the last occurrence of each section', async () => {
  const store = await checklist([
    { text: 'Lease', section: 'Legal' },
    { text: 'Budget', section: 'Finance' },
    { text: 'Consents', section: 'Legal' },
  ]);
  const to = path.join(root, 'template.csv');
  expect(await exportItems(store, to)).toMatchObject({ ok: true });
  const saved = fs.readFileSync(to, 'utf8');
  const rows = saved.trim().split('\r\n');
  expect(rows).toEqual([
    'No.,Section,Request',
    '1,Legal,Lease',
    '2,Finance,Budget',
    ...Array(5).fill(',Finance,'),
    '3,Legal,Consents',
    ...Array(5).fill(',Legal,'),
  ]);
  expect(await exportItems(store, to)).toMatchObject({ ok: false });
  expect(fs.readFileSync(to, 'utf8')).toBe(saved);
});

it('keeps distinct earlier wording for identical requests in different sections', async () => {
  const text = 'Provide the executed agreement.';
  const items = [
    { text, section: 'Legal', was: 'Send the signed lease.' },
    { text, section: 'Finance', was: 'Send the signed credit agreement.' },
    { text, section: 'Corporate' },
  ];
  const store = await checklist(items);
  const to = path.join(root, 'same-requests.csv');
  expect(await exportItems(store, to)).toMatchObject({ ok: true });
  const preview = await previewTemplate(store, { ...choices, path: to });
  if (!preview.ok) throw chained(preview.error.message, preview.error);
  expect(unmatched(preview.value.items)).toEqual(items);
});

it('treats a request that is only spaces as padding, not an item, and keeps a lone period as written', async () => {
  const store = await checklist([{ text: 'Held request' }]);
  const file = path.join(root, 'blank-looking.csv');
  fs.writeFileSync(file, 'No.,Section,Request\n1,Legal,Lease\n2,Legal,   \n3,Legal,.\n');
  expect(await previewTemplate(store, { ...choices, path: file })).toMatchObject({
    ok: true, value: { items: [{ text: 'Lease', section: 'Legal' }, { text: '.', section: 'Legal' }], skipped: 1 },
  });
}, processTimeout);

it('keeps requests as written when one item\'s text is another item\'s earlier wording', async () => {
  const store = await checklist([
    { text: 'Provide all executed leases.', section: 'Legal', was: 'Provide leases.' },
    { text: 'Provide leases.', section: 'Property' },
  ]);
  const file = path.join(root, 'earlier.csv');
  fs.writeFileSync(file, 'No.,Section,Request\n1,Legal,Provide all executed leases.\n2,Property,Provide leases.\n');
  const preview = await previewTemplate(store, { ...choices, path: file });
  expect(preview).toMatchObject({ ok: true, value: { useReword: [] } });
  expect(preview.ok && preview.value.items.map((item) => item.text))
    .toEqual(['Provide all executed leases.', 'Provide leases.']);
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
