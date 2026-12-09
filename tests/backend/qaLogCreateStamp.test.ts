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
