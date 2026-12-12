// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { restoreAside, saveLog, sha256 } from '../../src/backend/qaLogFolder';
import { folder, at, interruptAfterMove, ageAsideFiles } from './qaLogInterruptedSaveFixture';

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
