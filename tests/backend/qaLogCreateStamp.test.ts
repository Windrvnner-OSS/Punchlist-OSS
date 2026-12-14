// @vitest-environment node
// A new log's stamp comes with the write itself, so a poll right after creation finds the file unchanged.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { resultValue } from '../../src/domain/result';
import { libreOfficeConverter } from '../../src/backend/convert';
import { exportDocument } from '../../src/domain/sheets';
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { hasOffice, soffice } from './officePrerequisites';

vi.setConfig(processDeadlines('testTimeout'));

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

it('returns the stamp of the bytes it wrote, also under a renamed file', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-create-'));
  folders.push(folder);
  const logs = nodeQaLogs({});
  const bytes = (text: string) => new TextEncoder().encode(text);
  const first = resultValue(await logs.create({ folder, file: 'Log.csv', bytes: bytes('a,b\n1,2\n') }));
  expect(first.stamp).toBe(resultValue(await logs.stamp({ folder, file: first.file })));
  const second = resultValue(await logs.create({ folder, file: 'Log.csv', bytes: bytes('c,d\n') }));
  expect(second.file).not.toBe('Log.csv');
  expect(second.stamp).toBe(resultValue(await logs.stamp({ folder, file: second.file })));
});

function logStorage() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-create-'));
  folders.push(folder);
  const storage = path.join(folder, 'Punchlist');
  fs.mkdirSync(storage);
  return { folder, storage, logs: nodeQaLogs({ storageRoots: [storage] }) };
}

it.skipIf(!hasOffice)('creates and updates a Q&A log beside the Punchlist folder', async () => {
  const { folder, storage } = logStorage();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-create-lo-'));
  const convert = libreOfficeConverter({ soffice, profile });
  const logs = nodeQaLogs({ storageRoots: [storage], convert });
  const file = 'questions.xlsx';
  const bytes = await convert.workbook!(exportDocument('Sheet1', [['Question'], ['What changed?']]));
  const created = resultValue(await logs.create({ folder, file, bytes }));
  const read = resultValue(await logs.read({ folder, file }, { sheet: 'Sheet1', headerRow: 1 }));
  expect(read.stamp).toBe(created.stamp);
  const step = { kind: 'cell' as const, row: 1, col: 1, value: 'Nothing' };
  const saved = await logs.save({ folder, file, sheet: 'Sheet1', steps: [step], stamp: read.stamp });
  expect(saved).toMatchObject({ ok: true, value: { status: 'written' } });
  const after = resultValue(await logs.read({ folder, file }, { sheet: 'Sheet1', headerRow: 1 }));
  expect(after.rows).toEqual([['What changed?', 'Nothing']]);
}, processTimeout);

it.each(['directly', 'through a link'])('refuses a Q&A log inside Punchlist storage %s', async (route) => {
  const { folder, storage, logs } = logStorage();
  const destination = route === 'directly' ? storage : path.join(folder, 'alias');
  if (destination !== storage) fs.symlinkSync(storage, destination, 'junction');
  const file = 'questions.csv';
  const result = await logs.create({ folder: destination, file, bytes: Buffer.from('Question\n') });
  expect(result).toMatchObject({
    ok: false,
    error: { kind: 'invalid', message: expect.stringContaining(storage) },
  });
  expect(fs.existsSync(path.join(storage, file))).toBe(false);
});
