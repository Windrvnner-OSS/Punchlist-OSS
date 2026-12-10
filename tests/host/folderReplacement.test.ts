// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { folderKeeper, REOPEN_EVERY_MS } from '../../src/host/folderKeeper';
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
    await keeper.drain();
    vi.useRealTimers();
  }
}, processTimeout);


vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
