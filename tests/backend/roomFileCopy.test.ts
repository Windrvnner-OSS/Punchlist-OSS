// A data room file is copied to this PC under a working name and moved to its own name only when whole.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Listed } from '../../src/backend/documents';
import { bringFile, type RoomCopyPort, type Tally } from '../../src/backend/roomFileCopy';
import { processTimeout } from '../deadlines';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig({ testTimeout: processTimeout, hookTimeout: processTimeout });

let root = '';
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'room-copy-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const port: RoomCopyPort = {
  known: () => undefined,
  cached: async () => undefined,
  hashOf: () => null,
  learned: () => undefined,
  folderThere: () => true,
  away: 'The data room stopped answering',
};
const tally = (): Tally => ({ reading: 0, readFrom: 0, readMs: 0, bytes: 0, brought: 0 });

function room(bytes: Buffer) {
  const abs = path.join(root, 'room', 'Term sheet.pdf');
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, bytes);
  const stat = fs.statSync(abs);
  return { f: { abs, size: stat.size, mtimeMs: stat.mtimeMs } as Listed, folder: { path: path.dirname(abs) } as never };
}

describe('bringing a data room file across', () => {
  it('copies it whole under its own name and leaves no working file', async () => {
    const bytes = Buffer.alloc(5 * 1024 * 1024, 7);
    const into = path.join(root, 'work', '0');
    const got = await bringFile(port, 'd1', room(bytes), into, tally());
    expect(got.local).toBe(path.join(into, 'Term sheet.pdf'));
    expect(fs.readFileSync(got.local as string).equals(bytes)).toBe(true);
    expect(fs.readdirSync(into)).toEqual(['Term sheet.pdf']);
  });

  it('writes to a working name first, never to the final name', async () => {
    const into = path.join(root, 'work', '0');
    const target = path.join(into, 'Term sheet.pdf');
    const opened: string[] = [];
    const real = fs.createWriteStream;
    vi.spyOn(fs, 'createWriteStream').mockImplementation(((file: fs.PathLike, options?: unknown) => {
      opened.push(String(file));
      return real(file, options as never);
    }) as typeof fs.createWriteStream);
    await bringFile(port, 'd1', room(Buffer.from('terms')), into, tally());
    expect(opened).toHaveLength(1);
    expect(opened[0]).not.toBe(target);
    expect(opened[0]).toMatch(/Term sheet\.pdf\.\d+-[0-9a-f-]{36}\.tmp$/);
  });

  it('leaves no file under the final name when it cannot be moved into place', async () => {
    const into = path.join(root, 'work', '0');
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    });
    const got = await bringFile(port, 'd1', room(Buffer.from('terms')), into, tally());
    expect(got.local).toBeNull();
    expect(fs.existsSync(path.join(into, 'Term sheet.pdf'))).toBe(false);
    expect(fs.existsSync(into) ? fs.readdirSync(into) : []).toEqual([]);
  });

  it('names this PC as the end that failed when the finished copy cannot be kept', async () => {
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    });
    const got = await bringFile(port, 'd1', room(Buffer.from('terms')), path.join(root, 'work', '0'), tally());
    const broke = 'The working folder on this PC could not be written to.';
    expect(got).toMatchObject({ hash: null, local: null, broke });
  });

  it('tries again when the finished copy is held for a moment', async () => {
    const real = fs.renameSync;
    let held = 2;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (held-- > 0) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      return real(from, to);
    });
    const into = path.join(root, 'work', '0');
    const got = await bringFile(port, 'd1', room(Buffer.from('terms')), into, tally());
    expect(got.local).toBe(path.join(into, 'Term sheet.pdf'));
    expect(fs.readFileSync(got.local as string, 'utf8')).toBe('terms');
  });
});
