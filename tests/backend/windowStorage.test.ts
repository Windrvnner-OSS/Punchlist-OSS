// @vitest-environment node
import fs from 'node:fs';
import { serialize } from 'node:v8';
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

it('preserves damaged files and starts with empty window data and imports', async () => {
  const damaged = [['window-local.json', '{"prefs":'], ['window-imports.data', 'garbage']];
  for (const [name, text] of damaged) folder.write(name, text);
  const storage = windowStorage(folder);
  expect(storage.local.snapshot()).toMatchObject({ ok: true, value: { values: {} } });
  expect(await storage.keptImports.read(() => {})).toEqual([]);
  const saved = folder.list().map((name) => folder.read(name));
  expect(saved).toEqual(expect.arrayContaining(damaged.map(([, text]) => text)));
  expect(storage.local.write(KEPT_TEXT_KEY, { draft: 'Still typing' }).ok).toBe(true);
  const restarted = windowStorage(nodeFolder(root));
  expect(restarted.local.read(KEPT_TEXT_KEY)).toEqual({ draft: 'Still typing' });
  expect(await restarted.keptImports.read(() => {})).toEqual([]);
});

it('writes a choice without reading or rewriting the kept workbook', async () => {
  const writes: number[] = [];
  const reads: string[] = [];
  const storage = windowStorage({
    ...folder,
    read(name) {
      reads.push(name);
      return folder.read(name);
    },
    write(name, text) {
      writes.push(text.length);
      folder.write(name, text);
    },
  });
  const bytes = new Uint8Array(8 * 1024 * 1024).fill(127);
  const table = { key: 'qa:deal', part: 'table', value: { rows: questions, bytes } };
  expect(storage.keptImports.write([table])).toBe(true);
  writes.length = 0;
  const choice = { key: 'qa:deal', part: 'choices', value: { sheet: 'Log' } };
  expect(storage.keptImports.write([choice])).toBe(true);
  expect(reads.every((name) => name === 'window-imports.data')).toBe(true);
  expect(writes.length).toBeGreaterThan(0);
  expect(Math.max(...writes)).toBeLessThan(bytes.length);
  const reopened = await windowStorage(nodeFolder(root)).keptImports.read(() => {});
  if (typeof reopened === 'string') throw new Error('The workbook did not reopen');
  expect(reopened[1]).toEqual(choice);
  const saved = reopened[0].value as typeof table.value;
  expect(saved.rows).toEqual(questions);
  expect(Buffer.compare(saved.bytes, bytes)).toBe(0);
});

it('keeps readable drafts when a damaged imports file is set aside', async () => {
  const draft = { draft: '  Still typing  ' };
  expect(windowStorage(folder).local.write(KEPT_TEXT_KEY, draft).ok).toBe(true);
  folder.write('window-imports.data', 'garbage');
  const storage = windowStorage(nodeFolder(root));
  expect(await storage.keptImports.read(() => {})).toEqual([]);
  expect(storage.warnings).toEqual([expect.stringContaining('window-imports.data.damaged-')]);
  expect(storage.local.read(KEPT_TEXT_KEY)).toEqual(draft);
  expect(windowStorage(nodeFolder(root)).local.read(KEPT_TEXT_KEY)).toEqual(draft);
});

it('writes heartbeats separately from a large unsent draft', () => {
  const writes: string[] = [];
  const storage = windowStorage({
    ...folder,
    write(name, text) {
      writes.push(name);
      folder.write(name, text);
    },
  });
  const text = 'An unsent response to the financing diligence request.\n'.repeat(40_000);
  expect(storage.local.write(KEPT_TEXT_KEY, { text }).ok).toBe(true);
  writes.length = 0;
  expect(storage.local.write('alive', { window: '2026-12-02T01:00:00Z' }).ok).toBe(true);
  expect(writes).toEqual(['window-alive.json']);
  const restarted = windowStorage(nodeFolder(root));
  expect(restarted.local.read(KEPT_TEXT_KEY)).toEqual({ text });
  expect(restarted.local.read('alive')).toEqual({ window: '2026-12-02T01:00:00Z' });
});

it('keeps the previous workbook and choice if publishing the changed manifest fails', async () => {
  let refuse = false;
  const storage = windowStorage({
    ...folder,
    write(name, text) {
      if (refuse && name === 'window-imports.data') throw new Error('Manifest unavailable');
      folder.write(name, text);
    },
  });
  const table = { key: 'qa:deal', part: 'table', value: { rows: questions } };
  const choice = { key: 'qa:deal', part: 'choices', value: { sheet: 'Log' } };
  expect(storage.keptImports.write([table, choice])).toBe(true);
  const files = folder.list().sort();
  refuse = true;
  expect(storage.keptImports.write([{ ...choice, value: { sheet: 'Other' } }])).toBe(false);
  expect(folder.list().sort()).toEqual(files);
  expect(await windowStorage(nodeFolder(root)).keptImports.read(() => {})).toEqual([table, choice]);
});

it('keeps an older readable import when preferences are damaged and migrates it when its choices change', async () => {
  const table = { key: 'qa:deal', part: 'table', value: { rows: questions } };
  folder.write('window-imports.data', serialize([table]).toString('base64'));
  folder.write('window-local.json', '{"prefs":');
  const storage = windowStorage(nodeFolder(root));
  expect(storage.local.snapshot()).toMatchObject({ ok: true, value: { values: {} } });
  expect(await storage.keptImports.read(() => {})).toEqual([table]);
  const choice = { key: 'qa:deal', part: 'choices', value: { sheet: 'Reviewed' } };
  expect(storage.keptImports.write([choice])).toBe(true);
  expect(await windowStorage(nodeFolder(root)).keptImports.read(() => {})).toEqual([table, choice]);
});

it.each(['missing', 'damaged'])('sets aside an import with a %s part and keeps new imports', async (reason) => {
  const storage = windowStorage(folder);
  const table = { key: 'qa:deal', part: 'table', value: { rows: questions } };
  const choice = { key: 'qa:deal', part: 'choices', value: { sheet: 'Log' } };
  expect(storage.keptImports.write([table, choice])).toBe(true);
  const manifest = folder.read('window-imports.data');
  const files = JSON.parse(manifest ?? '[]') as string[];
  const readable = folder.read(files[0]);
  if (reason === 'missing') folder.remove?.(files[1]);
  else folder.write(files[1], 'damaged bytes');
  const reopened = windowStorage(nodeFolder(root));
  expect(await reopened.keptImports.read(() => {})).toEqual([]);
  expect(reopened.warnings).toEqual([expect.stringContaining('window-imports.data.damaged-')]);
  const backup = folder.list().find((name) => name.startsWith('window-imports.data.damaged-'))!;
  expect(folder.read(backup)).toBe(manifest);
  expect(reopened.keptImports.write([], true)).toBe(true);
  expect(reopened.keptImports.write([choice])).toBe(true);
  expect(await windowStorage(nodeFolder(root)).keptImports.read(() => {})).toEqual([choice]);
  expect(folder.read(files[0])).toBe(readable);
  if (reason === 'damaged') expect(folder.read(files[1])).toBe('damaged bytes');
});

it('sweeps staged or retired parts after a later successful write', async () => {
  let refuse = false;
  const storage = windowStorage({
    ...folder,
    modifiedAt: () => Date.now() + 10_000,
    write(name, text) {
      if (refuse && name === 'window-imports.data') throw new Error('Manifest unavailable');
      folder.write(name, text);
    },
    remove(name) {
      if (refuse) throw new Error('Delete unavailable');
      folder.remove?.(name);
    },
  });
  const choice = { key: 'qa:deal', part: 'choices', value: { sheet: 'Log' } };
  expect(storage.keptImports.write([choice])).toBe(true);
  refuse = true;
  expect(storage.keptImports.write([{ ...choice, value: { sheet: 'Other' } }])).toBe(false);
  const damaged = 'window-import-00000000-0000-0000-0000-000000000000.data.damaged-copy';
  folder.write(damaged, 'keep');
  refuse = false;
  expect(storage.keptImports.write([choice])).toBe(true);
  const manifest = JSON.parse(folder.read('window-imports.data') ?? '[]') as string[];
  expect(folder.list().sort()).toEqual([...manifest, 'window-imports.data', damaged].sort());
  expect(await windowStorage(nodeFolder(root)).keptImports.read(() => {})).toEqual([choice]);
});

it('retries removing a released claim again after the next owner write', async () => {
  let released: string | undefined;
  let failuresLeft = 2;
  const owner = windowStorage({
    ...folder,
    remove(name) {
      if (name.startsWith('window-imports.lock-') && (!released || name === released) && failuresLeft > 0) {
        released = name;
        failuresLeft--;
        throw Object.assign(new Error('The claim is busy'), { code: 'EBUSY' });
      }
      folder.remove(name);
    },
  }, []).keptImports;
  const first = { key: 'first', part: 'choices', value: 'First' };
  const next = { key: 'next', part: 'choices', value: 'Next' };
  const peer = { key: 'peer', part: 'choices', value: 'Peer' };
  expect(owner.write([first])).toBe(true);
  expect(folder.list()).toContain(released);
  expect(owner.write([next])).toBe(true);
  expect(folder.list().filter((name) => name.startsWith('window-imports.lock-'))).toEqual([]);
  const otherStore = windowStorage(nodeFolder(root), []).keptImports;
  expect(otherStore.write([peer])).toBe(true);
  expect(await otherStore.read(() => {})).toEqual([first, next, peer]);
});

it('merges writes from two stores that had both opened the old manifest', async () => {
  const first = windowStorage(nodeFolder(root)).keptImports;
  const second = windowStorage(nodeFolder(root)).keptImports;
  const table = { key: 'qa:first', part: 'choices', value: { sheet: 'Log' } };
  const paste = { key: 'issues:second', part: 'paste', value: 'Confirm lender consent.' };
  await first.read(() => {});
  await second.read(() => {});
  expect(first.write([table])).toBe(true);
  expect(second.write([paste])).toBe(true);
  expect(await windowStorage(nodeFolder(root)).keptImports.read(() => {})).toEqual([table, paste]);
});

it('leaves parts staged during another manifest publish alone', () => {
  const staged = 'window-import-00000000-0000-0000-0000-000000000001.data';
  const storage = windowStorage({
    ...folder,
    // A part written during the publish is newer than it, however coarse the file system's clock (#1716).
    modifiedAt: () => Date.now() + 10_000,
    write(name, text) {
      if (name === 'window-imports.data') folder.write(staged, 'Staged by another writer');
      folder.write(name, text);
    },
  });
  expect(storage.keptImports.write([{ key: 'qa:deal', part: 'choices', value: {} }])).toBe(true);
  expect(folder.read(staged)).toBe('Staged by another writer');
});

it('sweeps only abandoned temporary parts while a damaged manifest exists', () => {
  const saved = 'window-import-00000000-0000-0000-0000-000000000001.data';
  const orphan = 'window-import-00000000-0000-0000-0000-000000000002.data';
  folder.write('window-imports.data.damaged-copy', JSON.stringify([saved]));
  folder.write(saved, 'Recoverable');
  const temporary = `${orphan}.tmp`;
  folder.write(orphan, 'Possibly recoverable');
  folder.write(temporary, 'Incomplete');
  const old = new Date(0);
  fs.utimesSync(path.join(root, orphan), old, old);
  fs.utimesSync(path.join(root, temporary), old, old);
  expect(windowStorage(folder).keptImports.write([])).toBe(true);
  expect(folder.read(saved)).toBe('Recoverable');
  expect(folder.read(orphan)).toBe('Possibly recoverable');
  expect(folder.read(temporary)).toBeNull();
});

it('starts both clients when a peer moves a damaged preferences file first', () => {
  const name = 'window-local.json';
  folder.write(name, '{"prefs":');
  const peer = windowStorage(nodeFolder(root));
  const app = windowStorage({
    ...folder,
    move(from, to) {
      expect(peer.local.snapshot()).toMatchObject({ ok: true });
      folder.move?.(from, to);
    },
  });
  expect(app.local.snapshot()).toMatchObject({ ok: true, value: { values: {} } });
  expect(folder.list().filter((file) => file.startsWith(`${name}.damaged-`))).toHaveLength(1);
});

it('retains an older staging file until its writer has finished', () => {
  let survived = false;
  const second = windowStorage(nodeFolder(root)).keptImports;
  const first = windowStorage({
    ...folder,
    write(name, text) {
      folder.write(name, text);
      if (!name.startsWith('window-import-')) return;
      fs.utimesSync(path.join(root, name), new Date(0), new Date(0));
      expect(second.write([{ key: 'qa:second', part: 'choices', value: {} }])).toBe(true);
      survived = folder.read(name) === text;
    },
  }, []).keptImports;
  // The second writer changed the manifest while the first was staging its own part.
  expect(first.write([{ key: 'qa:first', part: 'choices', value: {} }])).toBe(false);
  expect(survived).toBe(true);
  const read = second.read(() => {});
  return expect(read).resolves.toEqual([{ key: 'qa:second', part: 'choices', value: {} }]);
});

it('does not reuse a cached part that has gone missing', async () => {
  const files = windowStorage(folder).keptImports;
  const table = { key: 'qa:deal', part: 'table', value: { rows: questions } };
  const next = { key: 'issues:deal', part: 'paste', value: 'Confirm the consent requirement.' };
  expect(files.write([table])).toBe(true);
  const [part] = JSON.parse(folder.read('window-imports.data') ?? '[]') as string[];
  folder.remove?.(part);
  expect(files.write([next])).toBe(true);
  expect(await windowStorage(nodeFolder(root)).keptImports.read(() => {})).toEqual([next]);
});


it('leaves an older part staged by a live peer process alone', () => {
  const part = `window-import-${process.ppid}-00000000-0000-0000-0000-000000000001.data`;
  folder.write(part, 'Still staging');
  fs.utimesSync(path.join(root, part), new Date(0), new Date(0));
  expect(windowStorage(folder).keptImports.write([])).toBe(true);
  expect(folder.read(part)).toBe('Still staging');
});

it.each(['.tmp', '.123-00000000-0000-4000-8000-000000000003.tmp'])(
  'sweeps an abandoned temporary part left by an interrupted write (%s)', (suffix) => {
    const orphan = `window-import-00000000-0000-0000-0000-000000000002.data${suffix}`;
    folder.write(orphan, 'An incomplete write');
    const old = new Date(0);
    fs.utimesSync(path.join(root, orphan), old, old);
    expect(windowStorage(folder).keptImports.write([])).toBe(true);
    expect(folder.read(orphan)).toBeNull();
  },
);


it('preserves every part when a truncated manifest no longer names all of them', async () => {
  const manifest = 'window-imports.data';
  const first = { key: 'qa:deal', part: 'choices', value: { sheet: 'Reviewed' } };
  const second = { key: 'issues:deal', part: 'paste', value: 'Confirm lender consent.' };
  expect(windowStorage(folder).keptImports.write([first, second])).toBe(true);
  const text = folder.read(manifest)!;
  const parts = JSON.parse(text) as string[];
  const bytes = parts.map((part) => folder.read(part));
  const truncated = text.slice(0, -10);
  folder.write(manifest, truncated);

  const restarted = windowStorage(nodeFolder(root));
  expect(await restarted.keptImports.read(() => {})).toEqual([]);
  expect(restarted.warnings).toEqual([expect.stringContaining('window-imports.data.damaged-')]);
  const backup = folder.list().find((name) => name.startsWith('window-imports.data.damaged-'))!;
  expect(folder.read(backup)).toBe(truncated);
  expect(restarted.keptImports.write([{ ...first, value: { sheet: 'New import' } }])).toBe(true);
  expect(parts.map((part) => folder.read(part))).toEqual(bytes);
});
