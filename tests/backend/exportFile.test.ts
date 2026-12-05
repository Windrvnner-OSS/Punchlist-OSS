// @vitest-environment node
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { checkExportPath, writeFileAtPath } from '../../src/backend/exportFile';

let folder: string;
const bytes = new TextEncoder().encode('new');

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'punchlist-export-'));
});

afterEach(async () => {
  await chmod(folder, 0o700);
  await rm(folder, { recursive: true, force: true });
});

test('rejects relative paths', async () => {
  expect(await writeFileAtPath('file.xlsx', bytes))
    .toMatchObject({ ok: false, error: { kind: 'invalid' } });
});

test('rejects missing folders', async () => {
  expect(await writeFileAtPath(join(folder, 'missing', 'file.xlsx'), bytes, ))
    .toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(await readdir(folder)).toEqual([]);
});

test('saves bytes and returns the full path', async () => {
  const path = join(folder, 'file.xlsx');
  expect(await checkExportPath(path)).toEqual({ ok: true, value: undefined });
  expect(await readdir(folder)).toEqual([]);
  expect(await writeFileAtPath(path, bytes)).toEqual({ ok: true, value: { path } });
  expect(await readFile(path, 'utf8')).toBe('new');
});

test('never replaces an existing file', async () => {
  const path = join(folder, 'file.xlsx');
  await writeFile(path, 'original');
  for (const result of [await checkExportPath(path), await writeFileAtPath(path, bytes)]) {
    expect(result).toMatchObject({ ok: false, error: { kind: 'conflict' } });
  }
  expect(await readFile(path, 'utf8')).toBe('original');
  expect(await readdir(folder)).toEqual(['file.xlsx']);
});

test('refuses a read-only folder without leaving a file', async () => {
  const path = join(folder, 'file.xlsx');
  await chmod(folder, 0o500);
  expect(await checkExportPath(path)).toMatchObject({ ok: false });
  expect(await writeFileAtPath(path, bytes)).toMatchObject({ ok: false });
  expect(await readdir(folder)).toEqual([]);
});
