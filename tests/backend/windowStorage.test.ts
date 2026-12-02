// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { windowStorage } from '../../src/backend/windowStorage';
import { KEPT_TEXT_KEY, type KeptImportPart } from '../../src/ports';

let folder: ReturnType<typeof nodeFolder>;
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-window-'));
  folder = nodeFolder(root, []);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const topics = [
  'Reconcile customer receipts to recognized revenue',
  'Confirm the facility agreement requires consent to assign receivables',
  'Provide the amended schedule of outstanding guarantees',
];
const questions = Array.from({ length: 2001 }, (_, i) => [
  String(i + 1), `${topics[i % topics.length]} for entity ${i + 1}.`, 'Counsel', '',
]);

it('retains the local choices and exact unsent text across a restart', () => {
  const { local } = windowStorage(folder);
  const snapshot = {
    prefs: { theme: 'light' },
    notThese: ['m1|q1'],
    alive: { window: '2026-12-02T01:00:00Z' },
    [KEPT_TEXT_KEY]: { 'edit-field': [['q1:response', { text: '  Still typing\n  ' }]] },
  };
  for (const [key, value] of Object.entries(snapshot)) expect(local.write(key, value).ok).toBe(true);

  const reopened = windowStorage(nodeFolder(root)).local;
  for (const [key, value] of Object.entries(snapshot)) expect(reopened.read(key)).toEqual(value);
  expect(reopened.write(KEPT_TEXT_KEY, null).ok).toBe(true);
  expect(windowStorage(folder).local.read(KEPT_TEXT_KEY)).toBeNull();
});

it('retains a kept workbook and its choices as typed data across a restart', async () => {
  const { keptImports } = windowStorage(folder);
  const parts: KeptImportPart[] = [
    { key: 'qa:deal', part: 'table', value: { rows: questions, bytes: new Uint8Array([0, 1, 128, 255]) } },
    { key: 'qa:deal', part: 'choices', value: { sheet: 'Log', accepted: new Set([1934, 2000]) } },
    { key: 'issues:deal', part: 'paste', value: 'A change of control needs lender consent.' },
  ];
  expect(await keptImports.write(parts)).toBe(true);
  const restarted = windowStorage(nodeFolder(root)).keptImports;
  expect(await restarted.read(() => {})).toEqual(parts);
  expect(await restarted.write([{ key: 'qa:deal', drop: true }])).toBe(true);
  expect(await windowStorage(folder).keptImports.read(() => {})).toEqual([parts[2]]);
});

it('leaves earlier storage and watchers alone when a replacement is refused', async () => {
  let refuse = false;
  const storage = windowStorage({ ...folder, write(name, text) {
    if (refuse) throw Object.assign(new Error('Unsafe to replace this file'), { code: 'ENOSPC' });
    folder.write(name, text);
  } });
  const before = { key: 'qa:deal', part: 'paste', value: 'The first workbook.' };
  const after = { ...before, value: 'A replacement workbook.' };
  const seen: string[] = [];
  storage.local.watch?.((key) => seen.push(key));
  expect(storage.local.write('prefs', { theme: 'dark' }).ok).toBe(true);
  expect(await storage.keptImports.write([before])).toBe(true);

  refuse = true;
  expect(storage.local.write('prefs', { theme: 'light' })).toMatchObject({ ok: false });
  expect(await storage.keptImports.write([after], true)).toBe(false);
  expect(seen).toEqual(['prefs']);
  const restarted = windowStorage(folder);
  expect(restarted.local.read('prefs')).toEqual({ theme: 'dark' });
  expect(await restarted.keptImports.read(() => {})).toEqual([before]);

  refuse = false;
  expect(storage.local.write('prefs', { theme: 'light' }).ok).toBe(true);
  expect(await storage.keptImports.write([after], true)).toBe(true);
  expect(await windowStorage(folder).keptImports.read(() => {})).toEqual([after]);
});
