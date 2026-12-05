// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { folderKeeper, REOPEN_EVERY_MS } from '../../src/desktop/folderKeeper';
import { processTimeout } from './hostLifecycleHarness';

const roots: string[] = [];

function tmp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-replacement-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('keeps the saved folder generation while a refused replacement waits for rollback recovery', async () => {
  vi.useFakeTimers();
  const root = tmp();
  const original = path.join(root, 'Original');
  const replacement = path.join(root, 'Replacement');
  let refuseOriginal = false;
  const commits = vi.fn();
  const start = vi.fn((folder: string) => {
    if (folder === replacement || refuseOriginal) throw new Error('Records unavailable');
    return { close: async () => {} };
  });
  const keeper = folderKeeper({
    start, localPath: path.join(root, 'local'), committed: commits, changed: () => {},
  });
  try {
    expect(await keeper.use(original)).toMatchObject({ ok: true });
    refuseOriginal = true;
    expect(await keeper.use(replacement)).toMatchObject({ ok: false });
    expect(keeper.state().path).toBe(original);
    expect(keeper.changing()).toBe(true);
    refuseOriginal = false;
    expect(await keeper.use(original)).toMatchObject({ ok: false });
    expect(keeper.backend()).toBeNull();
    await vi.advanceTimersByTimeAsync(REOPEN_EVERY_MS);
    expect(keeper.backend()).not.toBeNull();
    expect(commits).toHaveBeenCalledOnce();
  } finally {
    await keeper.close();
    vi.useRealTimers();
  }
}, processTimeout);

it('waits for an admitted native call on the original backend before it publishes a replacement', async () => {
  const root = tmp();
  const original = path.join(root, 'Original');
  const replacement = path.join(root, 'Replacement');
  const entered = vi.fn();
  const close = vi.fn(async () => {});
  const keeper = folderKeeper({
    start: (folder) => ({ close, folder }),
    localPath: path.join(root, 'local'), changed: () => {},
  });
  expect(await keeper.use(original)).toMatchObject({ ok: true });
  let finish!: () => void;
  const nativeCall = new Promise<void>((resolve) => { finish = resolve; });
  keeper.track(nativeCall);
  const switching = keeper.use(replacement).then((result) => {
    entered(result);
    return result;
  });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(entered).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  } finally {
    finish();
    await switching;
    await keeper.close();
  }
}, processTimeout);
