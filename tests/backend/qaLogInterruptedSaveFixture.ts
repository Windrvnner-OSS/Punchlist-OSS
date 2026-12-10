import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, vi } from 'vitest';
import { saveLog, sha256 } from '../../src/backend/qaLogFolder';
import { isRetainedStagingFolder } from '../../src/backend/temporaryFile.mjs';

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


export { folder, at, archiveNames, stagedLogs, interruptAfterMove, ageAsideFiles };
