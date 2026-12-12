import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { trackPaths } from './openedPaths';
import { sha256 } from '../../src/backend/qaLogFolder';
import { noted } from '../../src/ports/errorNotes';
import { bytes, list, FILE, withLog, read, asides, archiveNames, archiveHashes, save } from './qaLogFolderFixture';

describe('archive copy failures', () => {
  afterEach(() => vi.restoreAllMocks());
  it('retains the checked bytes if a peer displaced them and the archive refuses the copy', () => {
    const folder = withLog();
    const live = path.join(folder, FILE);
    const rename = fs.renameSync;
    const open = fs.openSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === live) fs.writeFileSync(live, 'Peer log');
      rename(from, to);
    });
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (String(file).includes('01. Archive') && flags === 'wx') throw new Error('Archive write refused');
      return open(file, flags, mode);
    });
    expect(() => save(folder, 'Updated log')).toThrow('Archive write refused');
    expect(sha256(fs.readFileSync(live))).toBe(sha256(bytes('Peer log')));
    expect(archiveHashes(folder)).toEqual([]);
    const retained = list(folder).filter((name) => name.endsWith('.old'));
    expect(retained.map((name) => read(folder, name)).sort()).toEqual(['Peer log', 'theirs']);
  });
  it('retains the checked workbook when archive directory creation is refused during a peer save', () => {
    const folder = withLog();
    const live = path.join(folder, FILE);
    const mkdir = fs.mkdirSync;
    vi.spyOn(fs, 'mkdirSync').mockImplementation(((dir: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
      if (dir === path.join(folder, '01. Archive')) {
        fs.writeFileSync(live, 'Peer log');
        throw Object.assign(new Error('Archive directory refused'), { code: 'EACCES' });
      }
      return Reflect.apply(mkdir, fs, [dir, options]);
    }) as typeof fs.mkdirSync);
    expect(() => save(folder, 'Updated log')).toThrow('Archive directory refused');
    expect(sha256(fs.readFileSync(live))).toBe(sha256(bytes('Peer log')));
    const retained = list(folder).filter((name) => name.endsWith('.old'));
    expect(retained.map((name) => sha256(fs.readFileSync(path.join(folder, name))))).toEqual([sha256(bytes('theirs'))]);
  });
  it('a share that drops while the archive copy is written keeps the full original', () => {
    const d = withLog();
    const write = fs.writeFileSync;
    const where = trackPaths();
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      if (where(file).includes('Archive')) {
        write(file, (data as Uint8Array).slice(0, 2), options);
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
      write(file, data, options);
    });
    expect(() => save(d, 'ours')).toThrow();
    vi.restoreAllMocks();
    expect(archiveHashes(d)).toEqual([]);
    expect(read(d)).toBe('theirs');
    expect(asides(d)).toEqual(['theirs']);
  });
  describe('an archive copy that fails never takes away another PC\'s file (#21)', () => {
    const eio = () => Object.assign(new Error('EIO'), { code: 'EIO' });
    const theirs = 'other PC archived this, the only copy';
    const archived = (d: string) => {
      const archive = path.join(d, '01. Archive');
      return archiveNames(archive).map((file) => read(archive, file));
    };
    it('when the name is refused after another PC made it (EIO on the claim)', () => {
      const d = withLog();
      const real = fs.openSync;
      vi.spyOn(fs, 'openSync').mockImplementation(((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
        if (String(p).includes('Archive') && flags === 'wx') { fs.writeFileSync(p, theirs); throw eio(); }
        return real(p, flags, mode);
      }) as typeof fs.openSync);
      expect(() => save(d, 'ours')).toThrow();
      vi.restoreAllMocks();
      expect(archived(d)).toEqual([theirs]);
      expect(read(d)).toBe('theirs');
    });
    const swapped = (fails: boolean) =>
      `when another PC put its copy over the claimed name before the write ${fails ? 'failed' : 'ran'}`;
    for (const fails of [true, false]) it(swapped(fails), () => {
      const d = withLog();
      const real = fs.writeFileSync;
      const where = trackPaths();
      vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        if (!where(file).includes('Archive')) return real(file, data, options);
        fs.rmSync(where(file));
        real(where(file), theirs);
        if (fails) throw eio();
        real(file, data, options);
      });
      try { save(d, 'ours'); }
      catch (error) { noted(error, 'a failure this test lets happen'); /* the failing write */ } vi.restoreAllMocks();
      expect(archived(d)).toEqual([theirs]);
      expect(read(d)).toBe('theirs');   // the save failed: the log is as it was
    });
    it('isolates a short archive copy even when its handle also refuses to close', () => {
      const d = withLog();
      const write = fs.writeFileSync;
      const close = fs.closeSync;
      const where = trackPaths();
      let wroteShort = false;
      vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        if (typeof file === 'number' && where(file).includes('Archive')) {
          fs.writeSync(file, (data as Uint8Array).slice(0, 2));
          wroteShort = true;
          throw eio();
        }
        write(file, data, options);
      });
      vi.spyOn(fs, 'ftruncateSync').mockImplementation(() => { throw eio(); });
      let refusedClose = false;
      vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
        const archive = where(fd).includes('Archive');
        close(fd);
        if (archive) {
          refusedClose = true;
          throw eio();
        }
      });
      expect(() => save(d, 'ours')).toThrow('EIO');
      expect(wroteShort).toBe(true);
      expect(refusedClose).toBe(true);
      vi.restoreAllMocks();
      expect(archived(d)).toEqual([]);
      expect(read(d)).toBe('theirs');
      expect(asides(d)).toEqual(['theirs']);
    });
    it('a copy whose handle fails to close does not authorize publication', () => {
      const d = withLog();
      const real = fs.closeSync;
      const where = trackPaths();
      vi.spyOn(fs, 'closeSync').mockImplementation(((fd: number) => {
        const archive = path.basename(path.dirname(where(fd))) === '01. Archive';
        real(fd);
        if (archive) throw eio();
      }) as typeof fs.closeSync);
      expect(() => save(d, 'ours')).toThrow();
      vi.restoreAllMocks();
      expect(archived(d)).toEqual([]);
      expect(read(d)).toBe('theirs');
    });
    it('on a share that gives no file numbers, a copy is still written and reported', () => {
      const d = withLog();
      const real = fs.fstatSync;
      vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, o?: never) => {
        const st = real(fd, o) as unknown as fs.BigIntStats;
        const noFileNumber = Object.create(Object.getPrototypeOf(st));
        return typeof st.ino === 'bigint' ? Object.assign(noFileNumber, st, { ino: 0n }) : st;
      }) as typeof fs.fstatSync);
      expect(save(d, 'ours')).toMatchObject({ status: 'written' });
      vi.restoreAllMocks();
      expect(archived(d)).toEqual(['theirs']);
      expect(read(d)).toBe('ours');
    });
    it('a copy whose write fails after its name was claimed does not authorize publication', () => {
      const d = withLog();
      const write = fs.writeFileSync;
      vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
        if (typeof file === 'number') throw eio();
        write(file, data, options);
      });
      expect(() => save(d, 'ours')).toThrow();
      vi.restoreAllMocks();
      expect(archived(d)).toEqual([]);
      expect(read(d)).toBe('theirs');
    });
  });
});
