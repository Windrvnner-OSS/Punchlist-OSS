// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { folderKeeper, REOPEN_EVERY_MS, saveSharedFolder, settingsProblem } from '../../src/host/folderKeeper';
import { processTimeout } from './hostLifecycleHarness';

const roots: string[] = [];

function tmp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-replacement-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
}, processTimeout);

it('keeps the saved folder generation while a refused replacement waits for rollback recovery', async () => {
  vi.useFakeTimers();
  const root = tmp();
  const original = path.join(root, 'Original');
  const replacement = path.join(root, 'Replacement');
  let refuseOriginal = false;
  const commits = vi.fn();
  const start = vi.fn((folder: string) => {
    if (folder === replacement) {
      throw new Error('replacement backend refused', { cause: new Error('EIO: records-47') });
    }
    if (refuseOriginal) throw new Error('previous backend refused', { cause: new Error('EIO: restore-48') });
    return { close: async () => {} };
  });
  const keeper = folderKeeper({
    start, localPath: path.join(root, 'local'), committed: commits, changed: () => {},
  });
  try {
    expect(await keeper.use(original)).toMatchObject({ ok: true });
    refuseOriginal = true;
    expect(await keeper.use(replacement)).toEqual({
      ok: false,
      error: {
        kind: 'failed',
        message: 'That folder can’t be used: replacement backend refused: EIO: records-47. '
          + 'Restoring the previous folder failed: previous backend refused: EIO: restore-48',
      },
    });
    expect(keeper.state().path).toBe(original);
    expect(keeper.changing()).toBe(true);
    refuseOriginal = false;
    expect(await keeper.use(original)).toMatchObject({ ok: false });
    expect(keeper.backend()).toBeNull();
    await vi.advanceTimersByTimeAsync(REOPEN_EVERY_MS);
    expect(keeper.backend()).not.toBeNull();
    expect(commits).toHaveBeenCalledOnce();
  } finally {
    await keeper.drain();
    vi.useRealTimers();
  }
}, processTimeout);


vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;

it('reports the original cause of a saved-folder start failure', async () => {
  const root = tmp();
  const folder = path.join(root, 'team');
  const localPath = path.join(root, 'local');
  fs.mkdirSync(folder);
  saveSharedFolder(localPath, folder);
  const keeper = folderKeeper({
    localPath,
    start() { throw new Error('Start rejected', { cause: new Error('EIO: records-47') }); },
  });
  try {
    expect(await keeper.openReady()).toBe(false);
    expect(keeper.state()).toEqual({
      path: folder, missing: `${folder} can’t be used: Start rejected: EIO: records-47`,
    });
  } finally {
    await keeper.drain();
  }
}, processTimeout);

it('reports a settings read error with its system cause', () => {
  const root = tmp();
  const error = new Error('EACCES: settings file-143');
  const read = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw error; });
  try {
    expect(settingsProblem(root)).toMatch(/settings file can’t be read right now.*EACCES: settings file-143/);
  } finally {
    read.mockRestore();
  }
});

it('reports a failed folder creation with the system diagnostic', async () => {
  const root = tmp();
  const target = path.join(root, 'target');
  const error = Object.assign(new Error('EACCES: mkdir folder-77', { cause: new Error('volume-84') }), {
    code: 'EACCES',
  });
  const keeper = folderKeeper({ localPath: path.join(root, 'local'), start: () => ({ close: async () => {} }) });
  const mkdir = vi.spyOn(fs, 'mkdirSync').mockImplementationOnce(() => { throw error; });
  try {
    expect(await keeper.use(target)).toEqual({
      ok: false, error: { kind: 'failed', message: 'That folder can’t be used: EACCES: mkdir folder-77: volume-84' },
    });
  } finally {
    mkdir.mockRestore();
    await keeper.drain();
  }
}, processTimeout);

it('keeps the saved folder and reports the cause when the earlier runtime cannot drain', async () => {
  const root = tmp();
  const previous = path.join(root, 'previous');
  const next = path.join(root, 'next');
  const localPath = path.join(root, 'local');
  fs.mkdirSync(previous);
  fs.mkdirSync(next);
  saveSharedFolder(localPath, previous);
  const settings = path.join(localPath, 'settings.json');
  const before = fs.readFileSync(settings);
  const refusal = new Error('Drain failed', { cause: new Error('EIO: pending write-418') });
  const close = vi.fn<() => Promise<void>>().mockRejectedValueOnce(refusal).mockResolvedValue(undefined);
  const keeper = folderKeeper({ localPath, start: () => ({ close }) });
  vi.useFakeTimers();
  try {
    expect(await keeper.openReady()).toBe(true);
    expect(await keeper.use(next)).toEqual({
      ok: false,
      error: { kind: 'failed', message: 'That folder can’t be used: Drain failed: EIO: pending write-418' },
    });
    expect(await keeper.use(next)).toMatchObject({ ok: false });
    expect(fs.readFileSync(settings)).toEqual(before);
    expect(keeper.state().path).toBe(previous);
    expect(keeper.backend()).not.toBeNull();
  } finally {
    await keeper.drain();
    vi.useRealTimers();
  }
}, processTimeout);


it('gives the missing-folder remedy before a stale start failure', async () => {
  const root = tmp();
  const folder = path.join(root, 'team');
  const localPath = path.join(root, 'local');
  fs.mkdirSync(folder);
  saveSharedFolder(localPath, folder);
  const keeper = folderKeeper({
    localPath,
    start() { throw new Error('Records temporarily unavailable'); },
  });
  try {
    expect(await keeper.openReady()).toBe(false);
    fs.rmdirSync(folder);
    expect(keeper.state()).toEqual({
      path: folder, missing: `${folder} can’t be found. Is OneDrive running and signed in?`,
    });
  } finally {
    await keeper.drain();
  }
}, processTimeout);

it.each(['saved choice', 'reopen'])('retries a failed path inspection for the %s without waiting', async (stage) => {
  const root = tmp();
  const folder = path.join(root, 'team');
  const localPath = path.join(root, 'local');
  fs.mkdirSync(folder);
  saveSharedFolder(localPath, folder);
  const realpath = fs.realpathSync.native;
  const fault = Object.assign(new Error('EIO: path inspection unavailable'), { code: 'EIO' });
  const inspect = vi.spyOn(fs.realpathSync, 'native');
  let blocked = stage === 'saved choice';
  inspect.mockImplementation((file, options) => {
    if (file === folder && blocked) throw fault;
    return realpath(file, options);
  });
  const keeper = folderKeeper({
    localPath, start: () => ({ close: async () => {} }), exists: () => !blocked || stage === 'reopen',
  });
  try {
    if (stage === 'reopen') {
      blocked = true;
      expect(await keeper.openReady()).toBe(false);
    }
    expect(keeper.state()).toMatchObject({
      path: folder, missing: expect.stringMatching(/Could not check.*EIO: path inspection unavailable/),
    });
    expect(await keeper.use(folder)).toMatchObject({
      ok: false, error: { kind: 'failed', message: expect.stringContaining('EIO: path inspection unavailable') },
    });
    blocked = false;
    expect(await keeper.openReady()).toBe(true);
  } finally {
    inspect.mockRestore();
    await keeper.drain();
  }
}, processTimeout);

it('keeps the exact settings before replacing a malformed shared-folder slot', () => {
  const local = tmp();
  const file = path.join(local, 'settings.json');
  const original = '{ "sharedFolder": {"folder":"/earlier"}, "indexAtOnce": 2 }';
  fs.writeFileSync(file, original);
  saveSharedFolder(local, '/team/Punchlist');
  const copies = fs.readdirSync(local).filter((name) => name.startsWith('settings.json.damaged-'));
  expect(copies.map((name) => fs.readFileSync(path.join(local, name), 'utf8'))).toEqual([original]);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ indexAtOnce: 2, sharedFolder: '/team/Punchlist' });
}, processTimeout);

it('refuses to rewrite settings with invalid UTF-8 in an unrelated slot', () => {
  const local = tmp();
  const file = path.join(local, 'settings.json');
  const bytes = Buffer.concat([Buffer.from('{"other":"A'), Buffer.from([0xc3]), Buffer.from('B"}')]);
  fs.writeFileSync(file, bytes);
  expect.soft(() => saveSharedFolder(local, '/team/Punchlist')).toThrow(expect.objectContaining({
    cause: expect.objectContaining({ code: 'ERR_ENCODING_INVALID_ENCODED_DATA' }),
  }));
  expect(fs.readFileSync(file)).toEqual(bytes);
}, processTimeout);
