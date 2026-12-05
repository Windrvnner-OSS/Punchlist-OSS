// @vitest-environment node
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
  expect(await writeFileAtPath('file.xlsx', bytes, { replace: false }))
    .toMatchObject({ ok: false, error: { kind: 'invalid' } });
});

test('rejects missing folders', async () => {
  expect(await writeFileAtPath(join(folder, 'missing', 'file.xlsx'), bytes, { replace: false }))
    .toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(await readdir(folder)).toEqual([]);
});

test('saves bytes and returns the full path', async () => {
  const path = join(folder, 'file.xlsx');
  expect(await checkExportPath(path, { replace: false })).toEqual({ ok: true, value: { stamp: '' } });
  expect(await readdir(folder)).toEqual([]);
  expect(await writeFileAtPath(path, bytes, { replace: false })).toEqual({ ok: true, value: { path } });
  expect(await readFile(path, 'utf8')).toBe('new');
});

test('preserves existing bytes unless replacement is explicit', async () => {
  const path = join(folder, 'file.xlsx');
  await writeFile(path, 'original');
  for (const result of [
    await checkExportPath(path, { replace: false }), await writeFileAtPath(path, bytes, { replace: false }),
  ]) {
    expect(result).toMatchObject({ ok: false, error: { kind: 'conflict' } });
  }
  expect(await readFile(path, 'utf8')).toBe('original');
  expect(await writeFileAtPath(path, bytes, { replace: true })).toEqual({ ok: true, value: { path } });
  expect(await readFile(path, 'utf8')).toBe('new');
  expect(await readdir(folder)).toEqual(['file.xlsx']);
});

test('refuses a read-only folder without leaving a temporary file', async () => {
  const path = join(folder, 'file.xlsx');
  await chmod(folder, 0o500);
  expect(await checkExportPath(path, { replace: true })).toMatchObject({ ok: false });
  expect(await writeFileAtPath(path, bytes, { replace: true })).toMatchObject({ ok: false });
  expect(await readdir(folder)).toEqual([]);
});

test('refuses to replace a file that changed after it was checked', async () => {
  const path = join(folder, 'memo.docx');
  await writeFile(path, 'old');
  const checked = await checkExportPath(path, { replace: true });
  if (!checked.ok) throw new Error(checked.error.message);
  await writeFile(path, 'newer edit');
  expect(await writeFileAtPath(path, bytes, { replace: true, stamp: checked.value.stamp }))
    .toMatchObject({ ok: false, error: { kind: 'conflict' } });
  expect(await readFile(path, 'utf8')).toBe('newer edit');
});

test('a replaced file keeps its permissions', async () => {
  const path = join(folder, 'private.xlsx');
  await writeFile(path, 'old', { mode: 0o600 });
  await chmod(path, 0o600);
  expect(await writeFileAtPath(path, bytes, { replace: true })).toEqual({ ok: true, value: { path } });
  expect((await stat(path)).mode & 0o777).toBe(0o600);
});
