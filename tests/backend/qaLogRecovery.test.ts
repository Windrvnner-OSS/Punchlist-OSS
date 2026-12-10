// @vitest-environment node
import { isRetainedStagingFolder } from '../../src/backend/temporaryFile.mjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keptEdits, restoreAside, saveLog, settleKept, sha256 } from '../../src/backend/qaLogFolder';
import { nodeQaLogs } from '../../src/backend/qaLogs';
import { datedWorkbookNames } from './qaLogWorkingFiles';

const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-log-recovery-'));
const at = new Date(2026, 10, 15, 16, 12);

const archiveNames = (dir: string) => fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => entry.name);
function stagedLogs(dir: string): Buffer[] {
  return fs.readdirSync(dir).filter(isRetainedStagingFolder).flatMap((name) => {
    const stage = path.join(dir, name);
    return fs.readdirSync(stage).map((file) => fs.readFileSync(path.join(stage, file)));
  });
}

function interruptAfterMove(dir: string, file: string, original: Uint8Array): string {
  const source = path.join(dir, file);
  fs.writeFileSync(source, original);
  const rename = fs.renameSync;
  let aside = '';
  const move = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (String(from) === source) {
      rename(from, to);
      aside = String(to);
    }
    throw new Error('Save interrupted after moving the original');
  });
  const link = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
    throw new Error('Save interrupted after moving the original');
  });
  const open = fs.openSync;
  const claim = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    if (file === source && flags === 'wx') throw new Error('Save interrupted after moving the original');
    return open(file, flags, mode);
  });
  try {
    expect(() => saveLog({ folder: dir, file, bytes: Buffer.from('unused update'), was: sha256(original), at }))
      .toThrow('Save interrupted after moving the original');
  } finally {
    move.mockRestore();
    link.mockRestore();
    claim.mockRestore();
  }
  expect(fs.existsSync(source)).toBe(false);
  expect(fs.readFileSync(aside)).toEqual(Buffer.from(original));
  return aside;
}

function ageAsideFiles(older: string, newer: string): void {
  const stat = fs.statSync;
  vi.spyOn(fs, 'statSync').mockImplementation(((file: fs.PathLike, options?: never) => {
    const record = stat(file, options) as fs.Stats;
    if (file === older) record.ctimeMs -= 180_000;
    if (file === newer) record.ctimeMs -= 120_000;
    return record;
  }) as typeof fs.statSync);
}

describe('recovering interrupted saves (#278)', () => {
  afterEach(() => vi.restoreAllMocks());
  const csv = Buffer.from('Question,Response\nList the outstanding permits.,The schedule is attached.\n');
  const workbook = fs.readFileSync(path.resolve('tests/fixtures/excel-1900.xlsx'));
  const prefix = 'Environmental permits and approval conditions '.repeat(5);

  it.each([
    ['same stem with two formats', 'Lender log.csv', 'Lender log.xlsx', csv, workbook],
    ['same long prefix with one format', `${prefix}Water.xlsx`, `${prefix}Access.xlsx`, workbook,
      fs.readFileSync(path.resolve('tests/fixtures/excel-1904.xlsx'))],
  ])('restores each original when both paths are missing: %s', (_, fileA, fileB, dataA, dataB) => {
    const dir = folder();
    try {
      const first = interruptAfterMove(dir, fileA, dataA);
      const second = interruptAfterMove(dir, fileB, dataB);
      ageAsideFiles(first, second);
      expect(restoreAside(dir, fileA)).toBe(true);
      expect(sha256(fs.readFileSync(path.join(dir, fileA)))).toBe(sha256(dataA));
      expect(sha256(fs.readFileSync(second))).toBe(sha256(dataB));
      expect(restoreAside(dir, fileB)).toBe(true);
      expect(sha256(fs.readFileSync(path.join(dir, fileB)))).toBe(sha256(dataB));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers a log with a multibyte filename near the byte limit', () => {
    const dir = folder();
    const file = `${'環境許認可の条件及び期限'.repeat(6)} Certification schedule v2.csv`;
    try {
      const aside = interruptAfterMove(dir, file, csv);
      expect(Buffer.byteLength(path.basename(aside))).toBeLessThanOrEqual(255);
      ageAsideFiles(aside, '');
      expect(restoreAside(dir, file)).toBe(true);
      expect(fs.readFileSync(path.join(dir, file))).toEqual(csv);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers a log under the other spelling of its name, as the app treats them as one log', () => {
    const dir = folder();
    try {
      const aside = interruptAfterMove(dir, 'Lender log.csv', csv);
      ageAsideFiles(aside, '');
      expect(restoreAside(dir, 'Lender log.CSV')).toBe(true);
      expect(fs.readFileSync(path.join(dir, 'Lender log.CSV'))).toEqual(csv);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves an old working file whose original filename is unknown', () => {
    const dir = folder();
    try {
      const ambiguous = path.join(dir, '~Lender log 0a1b2c3d.old');
      fs.writeFileSync(ambiguous, workbook);
      ageAsideFiles(ambiguous, '');
      expect(restoreAside(dir, 'Lender log.csv')).toBe(false);
      expect(restoreAside(dir, 'Lender log.xlsx')).toBe(false);
      const file = 'Lender log.xlsx';
      const hash = sha256(workbook);
      fs.writeFileSync(path.join(dir, file), workbook);
      expect(keptEdits(dir, file)).toEqual([]);
      expect(settleKept(dir, file, [{ name: path.basename(ambiguous), hash }])).toEqual([]);
      const result = saveLog({ folder: dir, file, bytes: workbook, was: hash, at });
      expect(result.status).toBe('written');
      expect(fs.readFileSync(ambiguous)).toEqual(workbook);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('does not rewrite retained bytes when a peer edits the restored live workbook in place', () => {
  const dir = folder();
  const file = 'Q&A.csv';
  const original = Buffer.from('Question,Response\nList the permits.,Schedule 2\n');
  try {
    const aside = interruptAfterMove(dir, file, original);
    ageAsideFiles(aside, '');
    expect(restoreAside(dir, file)).toBe(true);
    fs.writeFileSync(path.join(dir, file), 'Question,Response\nList the permits.,Revised Schedule 3\n');
    expect(fs.readFileSync(aside)).toEqual(original);
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('Linkless save and restore never replace a peer', () => {
  const dir = folder();
  const file = 'Q&A.csv';
  const destination = path.join(dir, file);
  const original = Buffer.from(Array.from({ length: 2376 }, (_, index) => `${index + 1},Original ${index}\n`).join(''));
  const peer = Buffer.from(original.toString().replace('Original 1000', 'Peer edit 1000'));
  try {
    const saved = interruptAfterMove(dir, file, original);
    ageAsideFiles(saved, '');
    const open = fs.openSync;
    const rename = fs.renameSync;
    const installPeer = () => {
      if (fs.existsSync(destination)) return;
      const fd = open(destination, 'wx');
      try {
        fs.writeFileSync(fd, peer);
      } finally {
        fs.closeSync(fd);
      }
    };
    vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('Links unavailable'), { code: 'ENOTSUP' });
    });
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (file === destination && flags === 'wx') installPeer();
      return open(file, flags, mode);
    });
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === destination) installPeer();
      return rename(from, to);
    });
    expect.soft(restoreAside(dir, file)).toBe(false);
    expect.soft(fs.readFileSync(destination)).toEqual(peer);
    expect.soft(fs.existsSync(saved) && fs.readFileSync(saved)).toEqual(original);
    fs.rmSync(destination);
    vi.restoreAllMocks();
    ageAsideFiles(saved, '');
    expect(restoreAside(dir, file)).toBe(true);
    expect(fs.readFileSync(destination)).toEqual(original);
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function refuseFiveWorkbookClaims(target: string, code: string): void {
  const link = fs.linkSync;
  const open = fs.openSync;
  let publishing = false;
  vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
    if (destination === target && String(source).endsWith('.tmp')) {
      publishing = true;
      throw Object.assign(new Error('Workbook link refused'), { code });
    }
    link(source, destination);
  });
  let refusals = 0;
  vi.spyOn(fs, 'openSync').mockImplementation((name, flags, mode) => {
    if (publishing && name === target && flags === 'wx') {
      publishing = false;
      if (refusals >= 5) return open(name, flags, mode);
      refusals++;
      throw Object.assign(new Error('Workbook copy refused'), { code });
    }
    return open(name, flags, mode);
  });
}

function expectDormantArchives(dir: string, file: string, dormant: string[]): void {
  for (const name of dormant) {
    const saved = path.join(dir, name);
    const stat = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((item: fs.PathLike, options?: never) => {
      const info = stat(item, options) as fs.Stats;
      if (item === saved) info.ctimeMs -= 120_000;
      return info;
    }) as typeof fs.statSync);
    expect(keptEdits(dir, file)).toEqual([]);
    vi.mocked(fs.statSync).mockRestore();
  }
}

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
  try {
    const save = () => saveLog({ folder: dir, file, bytes: update, was: sha256(original), at });
    const archive = path.join(dir, '01. Archive');
    for (let attempt = 0; attempt < 5; attempt++) {
      expect(save()).toEqual({ status: 'later' });
      expect(fs.readFileSync(target)).toEqual(original);
      expect(archiveNames(archive)).toEqual([]);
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
    expect(archiveNames(path.join(dir, '01. Archive'))).toHaveLength(2);
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('recovers the live workbook after publication and immediate restoration are both refused', () => {
  const dir = folder();
  const file = 'Q&A.csv';
  const live = path.join(dir, file);
  const original = Buffer.from('Question,Response\nList the permits.,Schedule 2\n');
  fs.writeFileSync(live, original);
  const link = fs.linkSync;
  const open = fs.openSync;
  const unavailable = Object.assign(new Error('Share disconnected'), { code: 'EIO' });
  try {
    vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
      if (destination === live) throw unavailable;
      link(source, destination);
    });
    vi.spyOn(fs, 'openSync').mockImplementation((name, flags, mode) => {
      if (name === live && flags === 'wx') throw unavailable;
      return open(name, flags, mode);
    });
    expect(() => saveLog({ folder: dir, file, bytes: Buffer.from('Update'), was: sha256(original), at }))
      .toThrow('Share disconnected');
    vi.restoreAllMocks();
    expect(fs.existsSync(live)).toBe(false);
    const aside = fs.readdirSync(dir).find((name) => name.endsWith('.old'));
    expect(aside).toBeDefined();
    ageAsideFiles(path.join(dir, aside!), '');
    expect(restoreAside(dir, file)).toBe(true);
    expect(fs.readFileSync(live)).toEqual(original);
  } finally {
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
    expect(result).toEqual({ status: 'later' });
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

it('refuses to read a truncated live CSV when share identities cannot prove safe isolation', async () => {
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
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('recover') } });
    expect(stagedLogs(dir).map(sha256)).toEqual([sha256(proposed)]);
    const aside = fs.readdirSync(dir).find((name) => name.endsWith('.old'))!;
    expect(sha256(fs.readFileSync(path.join(dir, aside)))).toBe(sha256(original));
    fs.writeFileSync(live, original);
    const retry = saveLog({ folder: dir, file, bytes: rows('See signed permits'), was: sha256(original), at });
    expect(retry.status).toBe('written');
    const reopened = await nodeQaLogs({}).read({ folder: dir, file }, { sheet: 'Sheet1', headerRow: 1 });
    expect(reopened.ok).toBe(true);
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
    expect(saveLog({ folder: dir, file, bytes: proposed, was: sha256(original), at })).toEqual({ status: 'later' });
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
    expect(stamp).toMatchObject({ ok: false, error: { message: expect.stringContaining('recover') } });
    expect(stagedLogs(dir)).toEqual([proposed]);
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
