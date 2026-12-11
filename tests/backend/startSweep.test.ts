// Starting the backend removes what a process that is gone left in this PC's folders and this install's own share of
// the team folder, keeps every real file, and writes down any leftover it cannot remove.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { composeBackend } from '../../src/backend/compose';
import { StandInService } from '../../src/backend/service';
import { sweepAtStart } from '../../src/backend/startSweep';
import { temporaryFileName } from '../../src/backend/temporaryFile.mjs';
import { fail, ok } from '../../src/domain/result';
import type { FailureLog } from '../../src/ports/failures';
import { processTimeout } from '../deadlines';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig({ testTimeout: processTimeout, hookTimeout: processTimeout });

const DEAD = 2_147_483_000;
const gone = (target: string) => temporaryFileName(target).replace(`.${process.pid}-`, `.${DEAD}-`);
let root = '';
let tmp = '';
let before: string | undefined;
const home = (...parts: string[]) => path.join(root, 'home', ...parts);

function put(at: string, text = 'x') {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, text);
  return at;
}

const removalError = 'EBUSY: resource busy or locked';

function blockRemoval(at: string) {
  const stuck = fs.realpathSync.native(at);
  const real = fs.promises.rm;
  vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
    if (String(file) === stuck) throw Object.assign(new Error(removalError), { code: 'EBUSY' });
    return real(file, options);
  });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-sweep-'));
  tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp);
  before = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
});
afterEach(() => {
  vi.restoreAllMocks();
  if (before === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = before;
  fs.rmSync(root, { recursive: true, force: true });
});

const start = () =>
  composeBackend({
    sharedPath: home('shared'),
    localPath: home('local'),
    workPath: home('work'),
    label: 'This PC',
    user: () => 'adoe',
    service: new StandInService(),
  });

describe('starting the backend', () => {
  it('removes every leftover of a gone process in its own folders and keeps the real files', async () => {
    const deal = home('work', 'work', 'deal', '0', 'Term sheet.pdf');
    const leftovers = [
      put(gone(home('local', 'settings.json'))),
      put(gone(home('cli.json'))),
      put(gone(deal)),
      put(gone(path.join(tmp, 'upload.xlsx'))),
    ];
    const real = [
      put(home('local', 'settings.json')),
      put(home('cli.json')),
      put(deal),
      put(path.join(tmp, 'report.tmp')),
    ];
    const backend = start();
    try {
      await vi.waitFor(() => expect(leftovers.filter((file) => fs.existsSync(file))).toEqual([]));
      expect(real.filter((file) => !fs.existsSync(file))).toEqual([]);
    } finally {
      await backend.close();
    }
  });

  it("removes this install's staging folders in the team folder and leaves another PC's", async () => {
    const attachments = home('shared', 'attachments', 'd1');
    fs.mkdirSync(attachments, { recursive: true });
    const probe = start();
    const id = probe.installId;
    await probe.close();
    const ours = path.join(attachments, `punchlist-staging-${id}.${DEAD}-abc123`);
    const theirs = path.join(attachments, `punchlist-staging-other.${DEAD}-abc123`);
    fs.mkdirSync(ours);
    fs.mkdirSync(theirs);
    const backend = start();
    try {
      await vi.waitFor(() => expect(fs.existsSync(ours)).toBe(false));
      expect(fs.existsSync(theirs)).toBe(true);
    } finally {
      await backend.close();
    }
  });

  it('writes down a leftover it cannot remove, with the real error, and still starts', async () => {
    const stuck = put(gone(home('local', 'index.json')));
    blockRemoval(stuck);
    const backend = start();
    try {
      const causes = () => backend.failures.read().map((line) => line.cause).join('\n');
      await vi.waitFor(() => expect(causes()).toContain(removalError));
      expect(fs.existsSync(stuck)).toBe(true);
    } finally {
      await backend.close();
    }
  });

  it('reports both errors to stderr when a leftover cannot be removed and the failure log cannot write', async () => {
    const stuck = put(gone(home('local', 'index.json')));
    blockRemoval(stuck);
    const writeError = 'ENOSPC: no space left on device';
    const failures: FailureLog = {
      record: () => fail({ kind: 'failed', message: 'Cannot write failure log', cause: writeError }),
      read: () => [],
    };
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});

    await sweepAtStart({
      localPath: home('local'),
      workPath: home('work'),
      sharedPath: home('shared'),
      installId: 'this-install',
      failures,
      clock: () => '2026-01-01T00:00:00.000Z',
      stop: new AbortController().signal,
    });

    const output = stderr.mock.calls.map((args) => args.join(' ')).join('\n');
    expect(output).toContain(removalError);
    expect(output).toContain(writeError);
  });

  it('never sweeps inside the team folder, even when the install home holds it', async () => {
    const theirs = put(gone(home('shared', 'journal.jsonl')));
    const backend = start();
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(fs.existsSync(theirs)).toBe(true);
    } finally {
      await backend.close();
    }
  });

  it('does not sweep a shared descendant starting with two dots on an unowned pass', async () => {
    const localPath = home('shared', '..notes');
    const theirs = put(gone(path.join(localPath, 'journal.jsonl')));
    const ours = put(gone(home('work', 'index.json')));
    await sweepAtStart({
      localPath,
      workPath: home('work'),
      sharedPath: home('shared'),
      installId: 'this-install',
      failures: { record: () => ok(undefined), read: () => [] },
      clock: () => '2026-01-01T00:00:00Z',
      stop: new AbortController().signal,
    });
    expect(fs.existsSync(ours)).toBe(false);
    expect(fs.existsSync(theirs)).toBe(true);
  });

  it('never sweeps the team folder when it is reached through a link inside the install home', async () => {
    const theirs = put(gone(home('real-team', 'journal.jsonl')));
    fs.symlinkSync(home('real-team'), home('team-link'));
    const backend = composeBackend({
      sharedPath: home('team-link'),
      localPath: home('local'),
      workPath: home('work'),
      label: 'This PC',
      user: () => 'adoe',
      service: new StandInService(),
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(fs.existsSync(theirs)).toBe(true);
    } finally {
      await backend.close();
    }
  });
});
