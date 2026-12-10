import fs from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';
import { sha256 as hash } from '../../src/backend/qaLogFolder';
import { windowsPath } from '../../src/domain/sheets';

const workingFixtureId = (file: string, attempt: string) =>
  `~qa-log-${hash(Buffer.from(windowsPath(file)))}.${attempt}`;

/** A moved-aside fixture with a known original filename. */
export function asideFixtureName(file: string, opts: { base?: Uint8Array; attempt?: string } = {}): string {
  const ext = path.extname(file);
  const archive = `${path.basename(file, ext)} 2026-11-17 1000${ext}`;
  const id = workingFixtureId(file, opts.attempt ?? '0a1b2c3d');
  return `${id}.${hash(Buffer.from(archive))}.${hash(opts.base ?? new Uint8Array())}.old`;
}

export const temporaryFixtureName = (file: string, attempt: string): string => `${workingFixtureId(file, attempt)}.tmp`;

/** the folder's clock moves on two minutes: files made from now on read as made then, so the ones before are old */
export const later = () => {
  const wait = Date.now() + 30;
  while (Date.now() < wait) { /* so the files before are 20 ms older at least */ }
  const t0 = Date.now() - 10;
  const stat = fs.statSync;
  vi.spyOn(fs, 'statSync').mockImplementation(((file: fs.PathLike, options?: never) => {
    const s = stat(file, options) as fs.Stats;
    if (!s || s.ctimeMs < t0) return s;
    return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { ctimeMs: s.ctimeMs + 2 * 60_000 });
  }) as never);
};

/** Direct entries in the dated archive, excluding the separate moved-workbook recovery area. */
export function datedWorkbookNames(archive: string): string[] {
  return fs.readdirSync(archive, { withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
}
