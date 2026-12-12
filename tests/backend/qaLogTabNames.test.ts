import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Converter } from '../../src/backend/convert';
import { sha256 } from '../../src/backend/qaLogFolder';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { logHeaders } from '../../src/domain/qaLogLayout';
import type { Sheet } from '../../src/domain/sheets';
import { asideFixtureName, later } from './qaLogWorkingFiles';

let folder: string;
const file = 'Diligence.ods';
const savedTab = 'Q&A log';
const currentTab = 'Q&A LOG';
const columns = ['No.', 'Question', 'Response'];
const encode = (name: string, response: string) =>
  Buffer.from('PK\x03\x04' + JSON.stringify({ name, grid: [columns, ['1', 'Is funding confirmed?', response]] }));

function workbookReader(formula?: Sheet) {
  const sheets = async (file: string, _display?: boolean, formulas?: boolean): Promise<Sheet[]> => {
    if (formulas && formula && path.basename(file) === 'log.ods') return [formula];
    return [JSON.parse(fs.readFileSync(file, 'utf8').slice(4)) as Sheet];
  };
  const edit = async (file: string, sheet: string) => {
    const [current] = await sheets(file);
    if (current.name !== sheet) throw new Error('The edit requires the written tab name');
    return encode(sheet, 'Yes');
  };
  const convert: Converter = Object.assign(async () => '', { id: 'stand-in', sheets, edit });
  return nodeQaLogs({ convert });
}

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-linked-tab-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(folder, { recursive: true, force: true });
});

it('uses the saved mapping after a case-only tab rename', async () => {
  fs.writeFileSync(path.join(folder, file), encode(currentTab, 'Yes'));
  const layout = { headers: logHeaders({ columns }), mapping: { text: 1, response: 2 } };
  const read = await workbookReader().read({ folder, file }, { sheet: savedTab, headerRow: 1, layout });
  expect(read).toMatchObject({
    ok: true, value: { rows: [['1', 'Is funding confirmed?', 'Yes']], mapping: layout.mapping },
  });
});

function retainedResponse(name: string, response: string, retained: string) {
  const base = encode(name, response);
  const archive = path.join(folder, '01. Archive');
  fs.mkdirSync(archive);
  fs.writeFileSync(path.join(archive, 'Diligence 2026-11-17 1000.ods'), base);
  fs.writeFileSync(path.join(folder, asideFixtureName(file, { base })), encode(name, retained));
  later();
}

it('merges an archived response after a case-only tab rename', async () => {
  retainedResponse(savedTab, '', 'Yes');
  fs.writeFileSync(path.join(folder, file), encode(currentTab, ''));
  const read = await workbookReader().read({ folder, file }, { sheet: currentTab, headerRow: 1, kept: { text: 1 } });
  expect(read).toMatchObject({ ok: true, value: {
    kept: { steps: [{ kind: 'cell', row: 1, col: 2, value: 'Yes' }] },
  } });
});

it('protects formulas when the formula grid uses different tab casing', async () => {
  retainedResponse(savedTab, 'Yes', 'No');
  fs.writeFileSync(path.join(folder, file), encode(savedTab, 'Yes'));
  const formula = { name: currentTab, grid: [columns, ['1', 'Is funding confirmed?', '="Yes"']] };
  const read = await workbookReader(formula).read(
    { folder, file }, { sheet: savedTab, headerRow: 1, kept: { text: 1 } },
  );
  expect(read).toMatchObject({ ok: true, value: { kept: { steps: [], clashes: [0] } } });
});

it('passes the written tab name to the legacy workbook editor', async () => {
  const bytes = encode(currentTab, '');
  fs.writeFileSync(path.join(folder, file), bytes);
  const saved = await workbookReader().save({
    folder, file, sheet: savedTab, stamp: sha256(bytes),
    steps: [{ kind: 'cell', row: 1, col: 2, value: 'Yes' }],
  });
  expect(saved).toMatchObject({ ok: true, value: { status: 'written' } });
  expect(fs.readFileSync(path.join(folder, file))).toEqual(encode(currentTab, 'Yes'));
});
