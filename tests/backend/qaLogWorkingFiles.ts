import fs from 'node:fs';
import path from 'node:path';
import { expect, vi } from 'vitest';
import { keptEdits, sha256 as hash } from '../../src/backend/qaLogFolder';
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

export function refuseFiveWorkbookClaims(target: string, code: string): void {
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

export function expectDormantArchives(dir: string, file: string, dormant: string[]): void {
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
