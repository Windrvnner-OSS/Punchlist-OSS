import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { saveLog, sha256 } from '../../src/backend/qaLogFolder';

function folder(...dirs: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-qalog-'));
  for (const name of dirs) fs.mkdirSync(path.join(dir, name));
  return dir;
}
const bytes = (s: string) => new Uint8Array(Buffer.from(s));
const at = new Date(2026, 10, 15, 16, 12);
const list = (d: string) => fs.readdirSync(d).sort();
const FILE = 'Lender A Q&A.xlsx';
/** a folder holding the log, as the team keeps it */
function withLog(content = 'theirs', ...dirs: string[]): string {
  const dir = folder(...dirs);
  fs.writeFileSync(path.join(dir, FILE), content);
  return dir;
}
const read = (d: string, f = FILE) => fs.readFileSync(path.join(d, f), 'utf8');
const asides = (dir: string) => list(dir).filter((name) => name.endsWith('.old')).map((name) => read(dir, name));
const visibleEntries = (dir: string) => list(dir).filter((name) => !name.startsWith('~qa-'));
const archiveNames = (dir: string) => fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => entry.name).sort();
const archiveHashes = (folder: string) => {
  const archive = path.join(folder, '01. Archive');
  if (!fs.existsSync(archive)) return [];
  return archiveNames(archive).map((name) => sha256(fs.readFileSync(path.join(archive, name)))).sort();
};
/** Make newly created files look two minutes newer than the files already in the folder. */
const later = () => {
  const wait = Date.now() + 30;
  while (Date.now() < wait) { /* keep the earlier file older than the small clock lag */ }
  const cutoff = Date.now() - 10;
  const stat = fs.statSync;
  vi.spyOn(fs, 'statSync').mockImplementation(((file: fs.PathLike, options?: never) => {
    const info = stat(file, options) as fs.Stats;
    if (info && info.ctimeMs >= cutoff) info.ctimeMs += 2 * 60_000;
    return info;
  }) as typeof fs.statSync);
};
const save = (dir: string, content: string, was = sha256(bytes(read(dir)))) =>
  saveLog({ folder: dir, file: FILE, bytes: bytes(content), was, at });

export {
  folder, bytes, at, list, FILE, withLog, read, asides, visibleEntries, archiveNames, archiveHashes, later, save,
};

export function refuseLiveClaim(live: string) {
  const open = fs.openSync;
  vi.spyOn(fs, 'linkSync').mockImplementation(() => {
    throw Object.assign(new Error('No hard links'), { code: 'ENOTSUP' });
  });
  vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
    if (file === live && flags === 'wx') throw Object.assign(new Error('Busy'), { code: 'EBUSY' });
    return open(file, flags, mode);
  });
}
