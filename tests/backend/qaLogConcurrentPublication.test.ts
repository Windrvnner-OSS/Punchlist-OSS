import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { isRetainedStagingFolder } from '../../src/backend/temporaryFile.mjs';
import { saveLog, sha256 } from '../../src/backend/qaLogFolder';
import { sweepLeftovers } from '../../src/backend/leftovers';
import { datedWorkbookNames } from './qaLogWorkingFiles';
import {
  bytes, at, list, FILE, withLog, read, asides, visibleEntries, archiveHashes, later, save,
} from './qaLogFolderFixture';

describe('saving while another workbook can arrive', () => {
  afterEach(() => vi.restoreAllMocks());
  it('keeps the peer save and archives the base when the peer saves after the last check', () => {
    const d = withLog();
    const was = sha256(bytes('theirs'));
    const real = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      real(from, to);
      if (String(from) === path.join(d, FILE)) fs.writeFileSync(from, 'theirs, saved in that moment');
    });
    expect(save(d, 'ours', was)).toEqual({ status: 'later', reason: 'conflict' });
    vi.restoreAllMocks();
    expect(read(d)).toBe('theirs, saved in that moment');
    expect(visibleEntries(d)).toEqual(['01. Archive', FILE]);
    expect(asides(d)).toEqual(['theirs']);
    const archive = path.join(d, '01. Archive');
    expect(list(archive).map((file) => read(archive, file))).toEqual(['theirs']);
  });
  it.each(['link', 'exclusive copy'])('keeps the next save during %s cleanup (#280)', (method) => {
    const original = 'The reserve covers three months of operating expenses.';
    const revised = 'The reserve now covers six months of operating expenses.';
    const d = withLog(original);
    const active = path.join(d, FILE);
    const peerAside = 'competing-save.old';
    const link = fs.linkSync;
    const rename = fs.renameSync;

    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (method === 'exclusive copy') throw Object.assign(new Error('No hard links'), { code: 'ENOTSUP' });
      link(from, to);
      if (to === active) rename(active, path.join(d, peerAside));
    });
    if (method === 'exclusive copy') {
      const close = fs.closeSync;
      const open = fs.openSync;
      let claim: number | undefined;
      vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        const fd = open(file, flags, mode);
        if (file === active && flags === 'wx') claim = fd;
        return fd;
      });
      vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
        const claimed = claim === fd;
        if (claimed) claim = undefined;
        close(fd);
        if (claimed) rename(active, path.join(d, peerAside));
      });
    }

    expect(save(d, revised)).toEqual({ status: 'written', archive: 'Lender A Q&A 2026-11-15 1612.xlsx' });
    expect(read(d, peerAside)).toBe(revised);
    expect(fs.existsSync(active)).toBe(false);
    const archive = path.join(d, '01. Archive');
    expect(datedWorkbookNames(archive).map((file) => read(archive, file))).toEqual([original]);
    expect(visibleEntries(d)).toEqual(['01. Archive', peerAside]);
    expect(asides(d)).toEqual([revised]);
  });
  // a working file another program holds as the save tidies up (a sync client uploading the new version)
  it('saves again without deleting working files left by an earlier call', async () => {
    const d = withLog();
    const remove = fs.rmSync;
    vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (String(file).startsWith(path.join(d, '~'))) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      remove(file, options);
    });
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from).endsWith('.old')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      rename(from, to);
    });
    expect(save(d, 'ours')).toMatchObject({ status: 'written' });
    expect(read(d)).toBe('ours');
    vi.restoreAllMocks();
    const stage = list(d).find(isRetainedStagingFolder)!;
    const [held] = list(path.join(d, stage));
    expect(await sweepLeftovers(d, { alive: () => false })).toBe(0);
    expect(read(path.join(d, stage), held)).toBe('ours');
    expect(save(d, 'ours again')).toMatchObject({ status: 'written' });
    later();
    expect(save(d, 'ours, later')).toMatchObject({ status: 'written' });
    expect(read(path.join(d, stage), held)).toBe('ours');
    expect(asides(d)).toEqual(['theirs']);
    expect(archiveHashes(d)).toEqual(['ours', 'ours again', 'theirs'].map((text) => sha256(bytes(text))).sort());
  });
});

function installPeerWorkbook(open: typeof fs.openSync, file: fs.PathLike, peer: string) {
  if (fs.existsSync(file)) return;
  const fd = open(file, 'wx');
  try {
    fs.writeFileSync(fd, peer);
  } finally {
    fs.closeSync(fd);
  }
}

const linklessAttempts = ['publication', 'finally', 'copy failure'] as const;
it.each(linklessAttempts)('Linkless save and restore never replace a peer (%s)', (attempt) => {
  const rows = Array.from({ length: 2376 }, (_, index) => `${index + 1},Original response ${index}`).join('\n');
  const peer = rows.replace('Original response 1300', 'Peer correction 1300');
  const folder = withLog(rows);
  const target = path.join(folder, FILE);
  const open = fs.openSync;
  const rename = fs.renameSync;
  try {
    vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('Links unavailable'), { code: 'ENOTSUP' });
    });
    let interrupted = false;
    let claimed: number | undefined;
    const write = fs.writeFileSync;
    vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
      if (attempt === 'copy failure' && file === claimed) throw new Error('Copy interrupted');
      write(file, data, options);
    });
    const close = fs.closeSync;
    vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
      close(fd);
      if (fd !== claimed) return;
      claimed = undefined;
      // Windows may refuse to remove the failed copy until its handle closes.
      fs.rmSync(target);
      installPeerWorkbook(open, target, peer);
    });
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (file === target && flags === 'wx') {
        if (attempt === 'finally' && !interrupted) {
          interrupted = true;
          throw new Error('Publication interrupted');
        }
        if (attempt === 'copy failure') {
          claimed = open(file, flags, mode);
          return claimed;
        }
        installPeerWorkbook(open, file, peer);
      }
      return open(file, flags, mode);
    });
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === target) {
        if (attempt === 'finally' && String(from).endsWith('.tmp')) throw new Error('Publication interrupted');
        installPeerWorkbook(open, to, peer);
      }
      return rename(from, to);
    });
    const save = () => saveLog({ folder, file: FILE, bytes: bytes('New draft'), was: sha256(bytes(rows)), at });
    if (attempt === 'finally') expect(save).toThrow('Publication interrupted');
    else if (attempt === 'copy failure') expect(save).toThrow('Copy interrupted');
    else expect(save()).toMatchObject({ status: 'later', reason: 'conflict' });
    expect(read(folder)).toBe(peer);
    expect(list(path.join(folder, '01. Archive')).map((name) => read(path.join(folder, '01. Archive'), name)))
      .toEqual([rows]);
  } finally {
    vi.restoreAllMocks();
  }
});
