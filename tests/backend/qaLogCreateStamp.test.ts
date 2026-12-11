// @vitest-environment node
// A new log's stamp comes with the write itself, so a poll right after creation finds the file unchanged.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { resultValue } from '../../src/domain/result';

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

it('creates and updates a Q&A log beside the Punchlist folder', async () => {
  const { folder, logs } = logStorage();
  const file = 'questions.csv';
  const bytes = Buffer.from('Question\nWhat changed?\n');
  const created = resultValue(await logs.create({ folder, file, bytes }));
  const read = resultValue(await logs.read({ folder, file }, { sheet: 'Sheet1', headerRow: 1 }));
  expect(read.stamp).toBe(created.stamp);
  const saved = await logs.save({ folder, file, sheet: 'Sheet1', steps: [], stamp: read.stamp });
  expect(saved).toMatchObject({ ok: true, value: { status: 'written' } });
});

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
