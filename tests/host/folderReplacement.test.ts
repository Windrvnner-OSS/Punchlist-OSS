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
  fs.mkdirSync(folder);
  saveSharedFolder(root, folder);
  const keeper = folderKeeper({
    localPath: root,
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
});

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
  const keeper = folderKeeper({ localPath: root, start: () => ({ close: async () => {} }) });
  const mkdir = vi.spyOn(fs, 'mkdirSync').mockImplementationOnce(() => { throw error; });
  try {
    expect(await keeper.use(target)).toEqual({
      ok: false, error: { kind: 'failed', message: 'That folder can’t be used: EACCES: mkdir folder-77: volume-84' },
    });
  } finally {
    mkdir.mockRestore();
    await keeper.drain();
  }
});
