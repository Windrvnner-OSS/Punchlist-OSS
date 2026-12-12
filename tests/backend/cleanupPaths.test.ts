import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { checkedFolderOverlap } from '../../src/backend/cleanupPaths';

it('resolves the candidate once when checking several protected roots', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-overlap-'));
  const folder = fs.mkdirSync(path.join(dir, 'candidate'), { recursive: true })!;
  const roots = [path.join(dir, 'other'), path.join(dir, 'unused'), folder];
  const resolve = vi.spyOn(fs.realpathSync, 'native');
  try {
    expect(checkedFolderOverlap('Folder', folder, roots)).toContain(`storage "${folder}"`);
    // The candidate and the matching protected root are each resolved once.
    expect(resolve.mock.calls.filter(([target]) => target === folder)).toHaveLength(2);
  } finally {
    resolve.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
