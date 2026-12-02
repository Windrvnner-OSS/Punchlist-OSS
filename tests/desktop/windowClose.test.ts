// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { MemoryKeptImports } from '../../src/adapters/keptImports';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { windowStorage } from '../../src/backend/windowStorage';
import { KEPT_TEXT_KEY } from '../../src/ports';
import { moveWindowStorage } from '../../src/shell/windowStorageMigration';

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-close-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it('keeps the last typed field and import choice when retrying a close before the timer', async () => {
  vi.resetModules();
  const folder = nodeFolder(root, []);
  let refused = true;
  const storage = windowStorage({ ...folder, write(name, data) {
    if (refused) throw new Error('Temporarily refused');
    folder.write(name, data);
  } });
  const drafts = await import('../../src/app/keptText');
  drafts.initializeKeptText(storage.local);
  const fields = await import('../../src/app/fieldDrafts');
  const imports = await import('../../src/app/keptImports');
  imports.initializeKeptImports(storage.keptImports);
  await imports.keptImportsReady;
  const { guardWindowClose } = await import('../../src/shell/keptText');
  const window = new EventTarget();
  const failures = vi.fn();
  guardWindowClose(window, fields.flushFieldDrafts, failures);
  const draft = { text: '  Latest response\n  ', base: '', rev: 0 };
  fields.registerFieldExit(() => fields.unsavedFields.set('q1:response', draft));
  const key = 'qa:deal';
  imports.keepImport(key, { choices: { mode: 'merge' }, paste: 'Keep the lender’s original words.' });

  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  expect(failures).toHaveBeenCalledOnce();
  refused = false;
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  const restarted = windowStorage(folder);
  expect(restarted.local.read(KEPT_TEXT_KEY)).toMatchObject({ 'edit-field': [['q1:response', draft]] });
  expect(await restarted.keptImports.read(() => {})).toContainEqual({
    key, part: 'choices', value: { mode: 'merge' },
  });
});

it('copies whole legacy imports once and never brings a cleared draft back', async () => {
  const legacy = new MemoryKeptImports();
  const local = new MemoryLocal();
  const loaded = [
    { key: 'qa:deal', part: 'submission', value: 'Older submission for a different workbook.' },
    { key: 'checklist', part: 'paste', value: 'Review the signed facility agreement.' },
  ];
  await legacy.write(loaded);
  const folder = nodeFolder(root);
  const storage = windowStorage(folder);
  const current = { key: 'qa:deal', part: 'table', value: new Uint8Array([1, 2, 3]) };
  expect(storage.keptImports.write([current])).toBe(true);
  const text = { composer: [['home', 'Who owns the outstanding guarantee?']] };
  const source = () => ({ [KEPT_TEXT_KEY]: text, prefs: { theme: 'light' }, 'attach-carries': ['pending'] });
  const failure = vi.spyOn(local, 'write').mockReturnValueOnce({
    ok: false, error: { kind: 'failed', message: 'Disk' },
  });
  expect(await moveWindowStorage(local, storage.keptImports, source, legacy)).toMatchObject({ ok: false });
  failure.mockRestore();

  expect((await moveWindowStorage(storage.local, storage.keptImports, source, legacy)).ok).toBe(true);
  expect(storage.local.read(KEPT_TEXT_KEY)).toEqual(text);
  expect(storage.local.read('attach-carries')).toEqual(['pending']);
  expect(await storage.keptImports.read(() => {})).toEqual([current, loaded[1]]);
  storage.local.write(KEPT_TEXT_KEY, null);
  storage.keptImports.write([{ key: 'checklist', drop: true }]);

  const restarted = windowStorage(folder);
  expect((await moveWindowStorage(restarted.local, restarted.keptImports, source, legacy)).ok).toBe(true);
  expect(restarted.local.read(KEPT_TEXT_KEY)).toBeNull();
  expect(await restarted.keptImports.read(() => {})).toEqual([current]);
});

it('retries migration when the previous kept imports are temporarily inaccessible', async () => {
  const disk = windowStorage(nodeFolder(root));
  const draft = { key: 'checklist', part: 'paste', value: 'Confirm the signed agreement.' };
  const legacy = new MemoryKeptImports();
  await legacy.write([draft]);
  const unavailable = { read: async () => 'memory' as const, write: () => false };
  expect(await moveWindowStorage(disk.local, disk.keptImports, () => ({}), unavailable)).toMatchObject({ ok: false });
  expect((await moveWindowStorage(disk.local, disk.keptImports, () => ({}), legacy)).ok).toBe(true);
  expect(await disk.keptImports.read(() => {})).toEqual([draft]);
});
