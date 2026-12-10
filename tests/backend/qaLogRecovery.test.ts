// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keptEdits, restoreAside, saveLog, settleKept, sha256 } from '../../src/backend/qaLogFolder';

const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-log-recovery-'));
const at = new Date(2026, 10, 15, 16, 12);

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

it.each(['EBUSY', 'EPERM', 'EACCES'])('returns later when workbook publication is refused with %s', (code) => {
  const dir = folder();
  const prefix = 'Workbook for lender due diligence '.repeat(7);
  const file = `${prefix}A.xlsx`;
  const peerFile = `${prefix}B.xlsx`;
  const target = path.join(dir, file);
  const original = fs.readFileSync(path.resolve('tests/fixtures/excel-1900.xlsx'));
  const update = fs.readFileSync(path.resolve('tests/fixtures/excel-1904.xlsx'));
  fs.writeFileSync(target, original);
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
  try {
    const save = () => saveLog({ folder: dir, file, bytes: update, was: sha256(original), at });
    const archive = path.join(dir, '01. Archive');
    for (let attempt = 0; attempt < 5; attempt++) {
      expect(save()).toEqual({ status: 'later' });
      expect(fs.readFileSync(target)).toEqual(original);
      expect(fs.existsSync(archive) ? fs.readdirSync(archive) : []).toEqual([]);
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
    expect(fs.readdirSync(path.join(dir, '01. Archive'))).toHaveLength(2);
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
    const staged = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
    expect(staged.map((name) => fs.readFileSync(path.join(dir, name)))).toEqual([proposed]);
    const archive = path.join(dir, '01. Archive');
    expect(fs.readdirSync(archive).map((name) => fs.readFileSync(path.join(archive, name)))).toEqual([original]);
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('restores the original if an exclusive publication writes only part of the new workbook', () => {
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
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
