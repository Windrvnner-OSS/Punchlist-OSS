// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { saveLog, sha256 } from '../../src/backend/qaLogFolder';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { datedWorkbookNames, expectDormantArchives, refuseFiveWorkbookClaims } from './qaLogWorkingFiles';
import { folder, at, archiveNames, stagedLogs } from './qaLogInterruptedSaveFixture';
import { expectOk } from '../expectOk';
import { installErrorNotes } from '../../src/ports/errorNotes';

it.each(['EBUSY', 'EPERM', 'EACCES'])('returns later when workbook publication is refused with %s', (code) => {
  const dir = folder();
  const prefix = 'Workbook for lender due diligence '.repeat(7);
  const file = `${prefix}A.xlsx`;
  const peerFile = `${prefix}B.xlsx`;
  const target = path.join(dir, file);
  const original = fs.readFileSync(path.resolve('tests/fixtures/excel-1900.xlsx'));
  const update = fs.readFileSync(path.resolve('tests/fixtures/excel-1904.xlsx'));
  fs.writeFileSync(target, original);
  refuseFiveWorkbookClaims(target, code);
  const notes: string[] = [];
  installErrorNotes((note) => notes.push(`${note.what}: ${note.text}`));
  try {
    const save = () => saveLog({ folder: dir, file, bytes: update, was: sha256(original), at });
    const archive = path.join(dir, '01. Archive');
    for (let attempt = 0; attempt < 5; attempt++) {
      expect(save()).toEqual({ status: 'later', reason: 'conflict' });
      expect(fs.readFileSync(target)).toEqual(original);
      const copies = archiveNames(archive).map((name) => fs.readFileSync(path.join(archive, name)));
      expect(copies).toEqual(Array.from({ length: attempt + 1 }, () => original));
    }
    const dormant = fs.readdirSync(dir).filter((name) => name.endsWith('.old'));
    expect(dormant).toHaveLength(5);
    const peerAt = new Date(at.getTime() + 2 * 60_000);
    fs.writeFileSync(path.join(dir, peerFile), original);
    expect(saveLog({ folder: dir, file: peerFile, bytes: update, was: sha256(original), at: peerAt }))
      .toMatchObject({ status: 'written' });
    for (const name of dormant) expect(fs.readFileSync(path.join(dir, name))).toEqual(original);
    const retryAt = new Date(at.getTime() + 4 * 60_000);
    expect(saveLog({ folder: dir, file, bytes: update, was: sha256(original), at: retryAt }))
      .toMatchObject({ status: 'written' });
    expect(fs.readFileSync(target)).toEqual(update);
    for (const name of dormant) expect(fs.readFileSync(path.join(dir, name))).toEqual(original);
    expectDormantArchives(dir, file, dormant);
    expect(archiveNames(archive)).toHaveLength(7);
    expect(notes.join('\n')).toContain('was refused');
  } finally {
    installErrorNotes(undefined);
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps both outputs when a peer takes the live name during an exclusive copy', () => {
  const dir = folder();
  const file = 'Q&A.csv';
  const live = path.join(dir, file);
  const original = Buffer.from('Question,Response\nWhen did the acquisition close?,June\n');
  const proposed = Buffer.from('Question,Response\nWhen did the acquisition close?,July\n');
  const peer = Buffer.from('Question,Response\nWhen did the acquisition close?,August\n');
  fs.writeFileSync(live, original);
  const link = fs.linkSync;
  const open = fs.openSync;
  try {
    vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
      if (destination === live) throw Object.assign(new Error('No hard links'), { code: 'ENOTSUP' });
      link(source, destination);
    });
    vi.spyOn(fs, 'openSync').mockImplementation((name, flags, mode) => {
      const fd = open(name, flags, mode);
      if (name === live && flags === 'wx') {
        fs.rmSync(live);
        fs.writeFileSync(live, peer);
      }
      return fd;
    });
    const result = saveLog({ folder: dir, file, bytes: proposed, was: sha256(original), at });
    expect(result).toEqual({ status: 'later', reason: 'conflict' });
    expect(fs.readFileSync(live)).toEqual(peer);
    expect(stagedLogs(dir)).toEqual([proposed]);
    const archive = path.join(dir, '01. Archive');
    expect(datedWorkbookNames(archive).map((name) => fs.readFileSync(path.join(archive, name)))).toEqual([original]);
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps both complete workbooks if an exclusive publication writes only part of the new workbook', () => {
  const dir = folder();
  const file = 'Q&A.csv';
  const live = path.join(dir, file);
  const original = Buffer.from('Question,Response\nPermit status,Approved\nRenewal date,August\n');
  const proposed = Buffer.from('Question,Response\nPermit status,Pending\nRenewal date,September\n');
  fs.writeFileSync(live, original);
  const link = fs.linkSync;
  const write = fs.writeFileSync;
  try {
    vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
      if (destination === live) throw Object.assign(new Error('No hard links'), { code: 'ENOTSUP' });
      link(source, destination);
    });
    vi.spyOn(fs, 'writeFileSync').mockImplementation((target, data, options) => {
      if (typeof target === 'number' && Buffer.from(data as Buffer).equals(proposed)) {
        write(target, proposed.subarray(0, 39), options);
        throw Object.assign(new Error('Copy interrupted'), { code: 'EIO' });
      }
      write(target, data, options);
    });
    expect(() => saveLog({ folder: dir, file, bytes: proposed, was: sha256(original), at }))
      .toThrow('Copy interrupted');
    expect(fs.readFileSync(live)).toEqual(original);
    expect(stagedLogs(dir)).toEqual([proposed]);
    const aside = fs.readdirSync(dir).find((name) => name.endsWith('.old'))!;
    expect(fs.readFileSync(path.join(dir, aside))).toEqual(original);
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each([false, true])('keeps peer edits during failed linkless publication (a second peer: %s)', (secondPeer) => {
  const dir = folder();
  const file = 'Q&A.csv';
  const live = path.join(dir, file);
  const questions = ['Permit renewal date', 'List environmental notices', 'Confirm change-of-control consent'];
  const rows = (answer: string) => Buffer.from('Question,Response\n' + Array.from({ length: 2376 }, (_, index) =>
    `Site ${1 + Math.floor(index / questions.length)}: ${questions[index % questions.length]},${answer}\n`).join(''));
  const original = rows('See Schedule 2');
  const proposed = rows('See updated Schedule 2');
  const peer = rows('See permitting tracker');
  const laterPeer = rows('See signed permit package');
  fs.writeFileSync(live, original);
  const link = fs.linkSync;
  const write = fs.writeFileSync;
  const remove = fs.rmSync;
  let interrupted = false;
  try {
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (to === live) throw Object.assign(new Error('No hard links'), { code: 'ENOTSUP' });
      link(from, to);
    });
    vi.spyOn(fs, 'writeFileSync').mockImplementation((target, data, options) => {
      if (!interrupted && typeof target === 'number' && Buffer.from(data as Buffer).equals(proposed)) {
        interrupted = true;
        throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
      }
      write(target, data, options);
    });
    const move = fs.renameSync;
    let isolated: string | undefined;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === live && interrupted) {
        move(live, path.join(dir, 'interrupted copy'));
        write(live, peer);
        isolated = String(to);
      }
      move(from, to);
      if (String(to) === isolated && secondPeer) write(live, laterPeer);
    });
    vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (target === live) {
        move(live, path.join(dir, 'interrupted copy'));
        write(live, peer);
      }
      remove(target, options);
    });
    expect(() => saveLog({ folder: dir, file, bytes: proposed, was: sha256(original), at })).toThrow('Disk full');
    expect(interrupted).toBe(true);
    expect(sha256(fs.readFileSync(live))).toBe(sha256(secondPeer ? laterPeer : peer));
    if (secondPeer) expect(sha256(fs.readFileSync(isolated!))).toBe(sha256(peer));
    expect(stagedLogs(dir).map(sha256)).toEqual([sha256(proposed)]);
    const aside = fs.readdirSync(dir).find((name) => name.endsWith('.old'))!;
    expect(sha256(fs.readFileSync(path.join(dir, aside)))).toBe(sha256(original));
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('leaves a readable live CSV alone when share identities cannot prove safe isolation', async () => {
  const dir = folder();
  const file = 'Q&A.csv';
  const live = path.join(dir, file);
  const headers = 'Question,Response\n';
  const rows = (answer: string) => Buffer.from(headers + Array.from({ length: 2376 }, (_, index) =>
    `List the renewal permits for site ${index + 1},${answer}\n`).join(''));
  const original = rows('See Schedule 2');
  const proposed = rows('See updated Schedule 2');
  fs.writeFileSync(live, original);
  const open = fs.openSync;
  const write = fs.writeFileSync;
  const link = fs.linkSync;
  const stat = fs.fstatSync;
  let liveFd: number | undefined;
  try {
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (to === live) throw Object.assign(new Error('No hard links'), { code: 'ENOTSUP' });
      link(from, to);
    });
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      const fd = open(file, flags, mode);
      if (file === live && flags === 'wx') liveFd = fd;
      return fd;
    });
    vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number, options?: never) => {
      const result = stat(fd, options);
      return fd === liveFd && typeof result.ino === 'bigint' ? Object.assign(result, { ino: 0n }) : result;
    }) as typeof fs.fstatSync);
    vi.spyOn(fs, 'writeFileSync').mockImplementation((target, data, options) => {
      if (target === liveFd) {
        write(target, headers, options);
        throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
      }
      write(target, data, options);
    });
    expect(() => saveLog({ folder: dir, file, bytes: proposed, was: sha256(original), at })).toThrow('Disk full');
    vi.restoreAllMocks();
    expect(fs.readFileSync(live, 'utf8')).toBe(headers);
    const result = await nodeQaLogs({}).read({ folder: dir, file }, { sheet: 'Sheet1', headerRow: 1 });
    expect(result).toMatchObject({ ok: true, value: { stamp: sha256(Buffer.from(headers)) } });
    expect(stagedLogs(dir).map(sha256)).toEqual([sha256(proposed)]);
    const aside = fs.readdirSync(dir).find((name) => name.endsWith('.old'))!;
    expect(sha256(fs.readFileSync(path.join(dir, aside)))).toBe(sha256(original));
    fs.writeFileSync(live, original);
    const retry = saveLog({ folder: dir, file, bytes: rows('See signed permits'), was: sha256(original), at });
    expect(retry.status).toBe('written');
    const reopened = await nodeQaLogs({}).read({ folder: dir, file }, { sheet: 'Sheet1', headerRow: 1 });
    expectOk(reopened);
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('does not report a linkless save as written when another file takes the name at close', () => {
  const dir = folder();
  const file = 'Q&A.csv';
  const live = path.join(dir, file);
  const original = Buffer.from('Question,Response\nPermit issued?,Yes\n');
  const proposed = Buffer.from('Question,Response\nPermit issued?,Pending\n');
  const peer = Buffer.from('Question,Response\nPermit issued?,See signed permit\n');
  fs.writeFileSync(live, original);
  const link = fs.linkSync;
  const open = fs.openSync;
  const close = fs.closeSync;
  let claim: number | undefined;
  try {
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (to === live) throw Object.assign(new Error('No hard links'), { code: 'ENOTSUP' });
      link(from, to);
    });
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      const fd = open(file, flags, mode);
      if (file === live && flags === 'wx') claim = fd;
      return fd;
    });
    vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
      close(fd);
      if (fd !== claim) return;
      claim = undefined;
      fs.renameSync(live, path.join(dir, 'peer-saved-aside.csv'));
      fs.writeFileSync(live, peer);
    });
    const saved = saveLog({ folder: dir, file, bytes: proposed, was: sha256(original), at });
    expect(saved).toEqual({ status: 'later', reason: 'conflict' });
    expect(fs.readFileSync(live)).toEqual(peer);
    expect(stagedLogs(dir)).toEqual([proposed]);
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('does not clear a receipt when a share creates the live name but reports that the claim failed', async () => {
  const dir = folder();
  const file = 'Q&A.csv';
  const live = path.join(dir, file);
  const original = Buffer.from('Question,Response\nPermit issued?,Yes\n');
  const proposed = Buffer.from('Question,Response\nPermit issued?,Pending\n');
  fs.writeFileSync(live, original);
  const link = fs.linkSync;
  const open = fs.openSync;
  try {
    vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (to === live) throw Object.assign(new Error('No hard links'), { code: 'ENOTSUP' });
      link(from, to);
    });
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      const fd = open(file, flags, mode);
      if (file === live && flags === 'wx') {
        fs.closeSync(fd);
        throw Object.assign(new Error('Share disconnected after claiming the name'), { code: 'EIO' });
      }
      return fd;
    });
    expect(() => saveLog({ folder: dir, file, bytes: proposed, was: sha256(original), at }))
      .toThrow('Share disconnected after claiming the name');
    vi.restoreAllMocks();
    expect(fs.readFileSync(live)).toEqual(Buffer.alloc(0));
    const stamp = await nodeQaLogs({}).stamp({ folder: dir, file });
    expect(stamp).toEqual({ ok: true, value: sha256(Buffer.alloc(0)) });
    expect(fs.readdirSync(dir).filter((name) => name.endsWith('.pending'))).toHaveLength(1);
    expect(fs.readdirSync(dir).some((name) => name.endsWith('.settled'))).toBe(false);
    expect(stagedLogs(dir)).toEqual([proposed]);
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
