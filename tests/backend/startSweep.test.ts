// Starting the backend removes what a process that is gone left in this PC's folders and this install's own share of the
// team folder, keeps every real file, and writes down any leftover it cannot remove.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { composeBackend } from '../../src/backend/compose';
import { StandInService } from '../../src/backend/service';
import { temporaryFileName } from '../../src/backend/temporaryFile.mjs';

const DEAD = 2_147_483_000;
const gone = (target: string) => temporaryFileName(target).replace(`.${process.pid}-`, `.${DEAD}-`);
let root = ''; let tmp = ''; let before: string | undefined;
const put = (at: string, text = 'x') => { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, text); return at; };
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-sweep-')); tmp = path.join(root, 'tmp'); fs.mkdirSync(tmp);
  before = process.env.TMPDIR; process.env.TMPDIR = tmp;
});
afterEach(() => { vi.restoreAllMocks(); process.env.TMPDIR = before; fs.rmSync(root, { recursive: true, force: true }); });
const start = () => composeBackend({
  sharedPath: path.join(root, 'home', 'shared'), localPath: path.join(root, 'home', 'local'), workPath: path.join(root, 'home', 'work'),
  label: 'This PC', user: () => 'adoe', service: new StandInService(),
});

describe('starting the backend', () => {
  it('removes every leftover of a gone process in its own folders and keeps the real files', async () => {
    const leftovers = [put(gone(path.join(root, 'home', 'local', 'settings.json'))), put(gone(path.join(root, 'home', 'cli.json'))),
      put(gone(path.join(root, 'home', 'work', 'work', 'deal', '0', 'Term sheet.pdf'))), put(gone(path.join(tmp, 'upload.xlsx')), 'x')];
    const real = [put(path.join(root, 'home', 'local', 'settings.json')), put(path.join(root, 'home', 'cli.json')),
      put(path.join(root, 'home', 'work', 'work', 'deal', '0', 'Term sheet.pdf')), put(path.join(tmp, 'report.tmp'))];
    const backend = start();
    try {
      await vi.waitFor(() => expect(leftovers.filter((file) => fs.existsSync(file))).toEqual([]));
      expect(real.filter((file) => !fs.existsSync(file))).toEqual([]);
    } finally { await backend.close(); }
  });
  it('removes this install\'s staging folders in the team folder and leaves another PC\'s', async () => {
    const shared = path.join(root, 'home', 'shared', 'attachments', 'd1'); fs.mkdirSync(shared, { recursive: true });
    const probe = start(); const id = probe.installId; await probe.close();
    const ours = path.join(shared, `punchlist-staging-${id}.${DEAD}-abc123`); const theirs = path.join(shared, `punchlist-staging-other.${DEAD}-abc123`);
    fs.mkdirSync(ours); fs.mkdirSync(theirs);
    const backend = start();
    try {
      await vi.waitFor(() => expect(fs.existsSync(ours)).toBe(false));
      expect(fs.existsSync(theirs)).toBe(true);
    } finally { await backend.close(); }
  });
  it('writes down a leftover it cannot remove, with the real error, and still starts', async () => {
    const stuck = put(gone(path.join(root, 'home', 'local', 'index.json')));
    const real = fs.promises.rm;
    vi.spyOn(fs.promises, 'rm').mockImplementation((async (p: fs.PathLike, o?: fs.RmOptions) => {
      if (String(p) === stuck) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return real(p, o);
    }) as typeof fs.promises.rm);
    const backend = start();
    try {
      await vi.waitFor(() => expect(backend.failures.read().map((line) => line.cause).join('\n')).toContain('EBUSY: resource busy or locked'));
      expect(fs.existsSync(stuck)).toBe(true);
    } finally { await backend.close(); }
  });
  it('never sweeps inside the team folder, even when the install home holds it', async () => {
    const theirs = put(gone(path.join(root, 'home', 'shared', 'journal.jsonl')));
    const backend = start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(fs.existsSync(theirs)).toBe(true);
    } finally { await backend.close(); }
  });
});
