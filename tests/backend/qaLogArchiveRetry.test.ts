import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { saveLog, sha256 } from '../../src/backend/qaLogFolder';
import { folder as qaFolder } from './qaLogFolderFixture';

it.each(['EBUSY', 'EPERM', 'EACCES'])('allows a retry after an archive exclusive open is refused (%s)', (code) => {
  const folder = qaFolder();
  const file = 'Q&A.csv';
  const original = Buffer.from('original log');
  const live = path.join(folder, file);
  fs.writeFileSync(live, original);
  const archive = path.join(folder, 'Archive');
  fs.mkdirSync(archive);
  const save = () => saveLog({
    folder, file, bytes: Buffer.from('updated log'), was: sha256(original), at: new Date(2026, 10, 15),
  });
  const open = fs.openSync;
  const fault = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    if (path.dirname(String(file)) === archive && flags === 'wx') {
      throw Object.assign(new Error('Archive exclusive open refused'), { code });
    }
    return open(file, flags, mode);
  });
  try {
    expect(save()).toEqual({ status: 'later', reason: 'conflict' });
    expect(fs.readFileSync(live, 'utf8')).toBe('original log');
    expect(fs.readdirSync(archive)).toEqual([]);
  } finally {
    fault.mockRestore();
  }
  expect(save()).toMatchObject({ status: 'written' });
  expect(fs.readFileSync(live, 'utf8')).toBe('updated log');
});

it('does not report a safe retry when a refused archive open may have created a file', () => {
  const folder = qaFolder();
  const file = 'Q&A.csv';
  const original = Buffer.from('original log');
  const live = path.join(folder, file);
  const archive = path.join(folder, 'Archive');
  fs.writeFileSync(live, original);
  fs.mkdirSync(archive);
  const open = fs.openSync;
  const fault = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    const fd = open(file, flags, mode);
    if (path.dirname(String(file)) !== archive || flags !== 'wx') return fd;
    fs.closeSync(fd);
    throw Object.assign(new Error('Archive open acknowledgment was lost'), { code: 'EBUSY' });
  });
  try {
    expect(() => saveLog({
      folder, file, bytes: Buffer.from('updated log'), was: sha256(original), at: new Date(2026, 10, 15),
    })).toThrow('Archive open acknowledgment was lost');
    expect(fs.readFileSync(live)).toEqual(original);
    expect(fs.readdirSync(archive)).toHaveLength(1);
  } finally {
    fault.mockRestore();
  }
});
