// @vitest-environment node
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fs from 'node:fs';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { errorText } from '../../src/domain/result';
import { isRetainedStagingFolder, placeWithoutReplacing } from '../../src/backend/temporaryFile.mjs';
import { checkExportPath, writeFileAtPath } from '../../src/backend/exportFile';
import { sweepLeftovers } from '../../src/backend/leftovers';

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
  expect(await writeFileAtPath('file.xlsx', bytes))
    .toMatchObject({ ok: false, error: { kind: 'invalid' } });
});

test('rejects missing folders', async () => {
  expect(await writeFileAtPath(join(folder, 'missing', 'file.xlsx'), bytes, ))
    .toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(await readdir(folder)).toEqual([]);
});

test('saves bytes and returns the full path', async () => {
  const path = join(folder, 'file.xlsx');
  expect(await checkExportPath(path)).toEqual({ ok: true, value: undefined });
  expect(await readdir(folder)).toEqual([]);
  expect(await writeFileAtPath(path, bytes)).toEqual({ ok: true, value: { path } });
  expect(await readFile(path, 'utf8')).toBe('new');
});

test('never replaces an existing file', async () => {
  const path = join(folder, 'file.xlsx');
  await writeFile(path, 'original');
  for (const result of [await checkExportPath(path), await writeFileAtPath(path, bytes)]) {
    expect(result).toMatchObject({ ok: false, error: { kind: 'conflict' } });
  }
  expect(await readFile(path, 'utf8')).toBe('original');
  expect(await readdir(folder)).toEqual(['file.xlsx']);
});

test('refuses a read-only folder without leaving a file', async () => {
  const path = join(folder, 'file.xlsx');
  await chmod(folder, 0o500);
  expect(await checkExportPath(path)).toMatchObject({ ok: false });
  expect(await writeFileAtPath(path, bytes)).toMatchObject({ ok: false });
  expect(await readdir(folder)).toEqual([]);
});

const refused = (code: string) => Object.assign(new Error(`${code}: refused`), { code });

test('a write that fails part way leaves no file at the final name and keeps its own error', async () => {
  const path = join(folder, 'file.xlsx');
  vi.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw refused('ENOSPC'); });
  const result = await writeFileAtPath(path, bytes);
  vi.restoreAllMocks();
  expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('ENOSPC') } });
  expect(await readdir(folder)).toEqual([]);
});

test('a file that appears after the check is never replaced', async () => {
  const path = join(folder, 'file.xlsx');
  const real = fs.linkSync;
  vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
    fs.writeFileSync(to, 'appeared');
    return real(from, to);
  });
  expect(await writeFileAtPath(path, bytes)).toMatchObject({ ok: false, error: { kind: 'conflict' } });
  vi.restoreAllMocks();
  expect(await readFile(path, 'utf8')).toBe('appeared');
  expect(await readdir(folder)).toEqual(['file.xlsx']);
});

test.each(['EPERM', 'ENOTSUP', 'EXDEV', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL'])(
  'saves where the destination cannot link a file (%s), still without replacing anything', async (code) => {
    const path = join(folder, 'file.xlsx');
    vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw refused(code); });
    expect(await writeFileAtPath(path, bytes)).toEqual({ ok: true, value: { path } });
    vi.restoreAllMocks();
    expect(await readFile(path, 'utf8')).toBe('new');
    expect(await readdir(folder)).toEqual(['file.xlsx']);
  });

test('where it cannot link, the name is created exclusively and the finished file written into it', async () => {
  const path = join(folder, 'file.xlsx');
  const real = fs.openSync;
  const flags: unknown[] = [];
  vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw refused('EPERM'); });
  vi.spyOn(fs, 'openSync').mockImplementation(((file: fs.PathLike, flag?: fs.OpenMode, mode?: fs.Mode) => {
    if (String(file) === path) flags.push(flag);
    return real(file, flag as fs.OpenMode, mode);
  }) as typeof fs.openSync);
  await writeFileAtPath(path, bytes);
  vi.restoreAllMocks();
  expect(flags).toEqual(['wx']);
});

test('where it cannot link, a write that fails removes the name it created and says why', async () => {
  const path = join(folder, 'file.xlsx');
  const real = fs.writeFileSync;
  vi.spyOn(fs, 'linkSync').mockImplementation(() => { throw refused('EPERM'); });
  vi.spyOn(fs, 'writeFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, data: never, options?: never) => {
    if (typeof target === 'number') throw refused('ENOSPC');
    return real(target, data, options);
  }) as typeof fs.writeFileSync);
  const result = await writeFileAtPath(path, bytes);
  vi.restoreAllMocks();
  expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('ENOSPC') } });
  const [recovery] = await readdir(folder);
  expect(recovery).toMatch(/^~punchlist-recovery-/);
  expect(await readFile(join(folder, recovery, 'captured.xlsx'))).toEqual(Buffer.alloc(0));
  expect(await checkExportPath(path)).toEqual({ ok: true, value: undefined });
});

test('where it cannot link, a destination that is not ours is never removed when the copy fails early', async () => {
  const path = join(folder, 'file.xlsx');
  vi.spyOn(fs, 'linkSync').mockImplementation(() => {
    fs.writeFileSync(path, 'other work');
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => { throw refused('ENOENT'); });
    throw refused('EPERM');
  });
  expect(await writeFileAtPath(path, bytes)).toMatchObject({ ok: false });
  vi.restoreAllMocks();
  expect(await readFile(path, 'utf8')).toBe('other work');
});

test('where it cannot link, a file that appears is still never replaced', async () => {
  const path = join(folder, 'file.xlsx');
  vi.spyOn(fs, 'linkSync').mockImplementation(() => {
    fs.writeFileSync(path, 'appeared');
    throw refused('EPERM');
  });
  const result = await writeFileAtPath(path, bytes);
  expect(result).toMatchObject({
    ok: false,
    error: { kind: 'conflict', message: expect.stringContaining('EPERM: refused') },
  });
  expect(result).toMatchObject({ error: { message: expect.stringContaining('EEXIST') } });
  vi.restoreAllMocks();
  expect(await readFile(path, 'utf8')).toBe('appeared');
  expect(await readdir(folder)).toEqual(['file.xlsx']);
});

test('a destination another program holds for a moment is tried again', async () => {
  const path = join(folder, 'file.xlsx');
  const real = fs.linkSync; let held = 2;
  vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
    if (held-- > 0) throw refused('EBUSY');
    return real(from, to);
  });
  expect(await writeFileAtPath(path, bytes)).toEqual({ ok: true, value: { path } });
  vi.restoreAllMocks();
  expect(await readFile(path, 'utf8')).toBe('new');
});

test('saves a file whose name is as long as the file system allows', async () => {
  const path = join(folder, `${'n'.repeat(250)}.xlsx`);
  expect(await writeFileAtPath(path, bytes)).toEqual({ ok: true, value: { path } });
  expect(await readFile(path, 'utf8')).toBe('new');
  expect(await readdir(folder)).toEqual([`${'n'.repeat(250)}.xlsx`]);
});

test('a long name made of two-byte letters is cut between letters, not inside one', async () => {
  const path = join(folder, `${'é'.repeat(120)}.xlsx`);
  expect(await writeFileAtPath(path, bytes)).toEqual({ ok: true, value: { path } });
  expect(await readdir(folder)).toEqual([`${'é'.repeat(120)}.xlsx`]);
});

test.each(['EIO', 'ENOENT'])(
  'startup keeps the complete export when the exclusive claim acknowledgment is lost (%s)', async (code) => {
    const destination = join(folder, 'file.xlsx');
    const open = fs.openSync;
    let staged = '';
    vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      const retained = fs.readdirSync(folder).find(isRetainedStagingFolder);
      if (!retained) throw new Error('The export was not staged');
      const [source] = fs.readdirSync(join(folder, retained));
      staged = join(folder, retained, source);
      throw refused('ENOTSUP');
    });
    vi.spyOn(fs, 'openSync').mockImplementation(((file: fs.PathLike, flag: fs.OpenMode, mode?: fs.Mode) => {
      const fd = open(file, flag, mode);
      if (file !== destination || flag !== 'wx') return fd;
      fs.closeSync(fd);
      throw refused(code);
    }) as typeof fs.openSync);

    try {
      const result = await writeFileAtPath(destination, bytes);
      expect(staged).not.toBe('');
      expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining(staged) } });
    } finally {
      vi.restoreAllMocks();
    }
    expect(await readFile(staged)).toEqual(Buffer.from(bytes));
    expect(await sweepLeftovers(folder, { alive: () => false })).toBe(0);
    expect(await readFile(staged)).toEqual(Buffer.from(bytes));
  },
);

test('reports the link failure when the fallback copy succeeds', () => {
  const staged = join(folder, 'stage');
  const target = join(folder, 'target');
  fs.writeFileSync(staged, 'full staged content');
  const link = refused('EPERM');
  const report = vi.fn();
  const linkSync = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
    throw link;
  });

  try {
    placeWithoutReplacing(staged, target, undefined, { reportLinkFailure: report });
    expect(fs.readFileSync(target, 'utf8')).toBe('full staged content');
    expect(report).toHaveBeenCalledExactlyOnceWith(link);
  } finally {
    linkSync.mockRestore();
  }
});

test('preserves the link failure and both the copy and cleanup failures', () => {
  const staged = join(folder, 'stage');
  const target = join(folder, 'target');
  fs.writeFileSync(staged, 'staged');
  const link = refused('EPERM');
  const copy = refused('ENOSPC');
  const cleanup = refused('EBUSY');
  const noteLink = vi.fn();
  vi.spyOn(fs, 'linkSync').mockImplementation(() => {
    throw link;
  });
  vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
    expect(noteLink).toHaveBeenCalledExactlyOnceWith(link);
    throw copy;
  });
  vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw cleanup; });
  try {
    let failure: unknown;
    try {
      placeWithoutReplacing(staged, target, undefined, { reportLinkFailure: noteLink });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      cause: link,
      errors: [{ cause: copy, errors: [copy, cleanup] }, link],
    });
    expect(noteLink).toHaveBeenCalledExactlyOnceWith(link);
    expect(errorText(failure)).toContain(link.message);
    expect(errorText(failure)).toContain(copy.message);
    expect(errorText(failure)).toContain(cleanup.message);
  } finally {
    vi.restoreAllMocks();
  }
});

test('keeps a retained export independent if working-file cleanup is refused', async () => {
  const target = join(folder, 'file.xlsx');
  const remove = fs.rmSync;
  let retained: string | undefined;
  const fault = vi.spyOn(fs, 'rmSync').mockImplementation((at, options) => {
    const name = String(at);
    if (name.includes('~punchlist-retained-stage-') && name.endsWith('.tmp')) {
      retained = name;
      throw refused('EBUSY');
    }
    remove(at, options);
  });
  try {
    expect(await writeFileAtPath(target, bytes)).toMatchObject({ ok: true });
  } finally {
    fault.mockRestore();
  }
  expect(retained).toBeDefined();
  await writeFile(target, 'edited in place');
  expect(await readFile(retained!)).toEqual(Buffer.from(bytes));
});
