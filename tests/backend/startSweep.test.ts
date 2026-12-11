// Starting the backend cleans this PC's leftovers without touching the team folder and reports cleanup failures.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { composeBackend } from '../../src/backend/compose';
import { StandInService } from '../../src/backend/service';
import * as startup from '../../src/backend/startSweep';
import { temporaryFileName } from '../../src/backend/temporaryFile.mjs';
import { fail, ok } from '../../src/domain/result';
import type { FailureLog } from '../../src/ports/failures';
import { processDeadlines } from '../setup/processDeadlines';

// Real-disk or process tests: a loaded CI shard can pass vitest's 5 s default (docs/development.md).
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const DEAD = 2_147_483_000;
const gone = (target: string) => temporaryFileName(target).replace(`.${process.pid}-`, `.${DEAD}-`);
let root = '';
let tmp = '';
const home = (...parts: string[]) => path.join(root, 'home', ...parts);

function put(at: string, text = 'x') {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, text);
  return at;
}

const removalError = 'EBUSY: resource busy or locked';

function blockRemoval(at: string, error = Object.assign(new Error(removalError), { code: 'EBUSY' })) {
  const stuck = fs.realpathSync.native(at);
  const real = fs.promises.rm;
  vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, options) => {
    if (String(file) === stuck) throw error;
    return real(file, options);
  });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-sweep-'));
  tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp);
  vi.stubEnv('TMPDIR', tmp);
  vi.stubEnv('TMP', tmp);
  vi.stubEnv('TEMP', tmp);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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

  it.each(['temp', 'home'])('keeps the shared journal under a staging-shaped ancestor in %s', async (place) => {
    const parent = place === 'temp' ? tmp : home();
    const sharedPath = path.join(parent, `punchlist-staging-${DEAD}-abc123`, 'team');
    const contents = '{"record":"saved work"}\n';
    const journal = put(path.join(sharedPath, 'changes-team.jsonl'), contents);
    const failures = { record: vi.fn(() => ok(undefined)), read: () => [] };
    await startup.sweepAtStart({
      sharedPath, localPath: home('local'), workPath: home('work'),
      failures, clock: () => 'now', stop: new AbortController().signal,
    });
    expect(fs.readFileSync(journal, 'utf8')).toBe(contents);
  });

  it.each(['in', 'source-pdfs'])('keeps a shared journal inside the document workspace %s', async (name) => {
    const sharedPath = home('work', 'work', name, 'team');
    const journal = put(path.join(sharedPath, 'changes-team.jsonl'), 'saved work');
    const backend = composeBackend({
      sharedPath, localPath: home('local'), workPath: home('work'),
      label: 'This PC', user: () => 'tester', service: new StandInService(),
    });
    try {
      expect(fs.readFileSync(journal, 'utf8')).toBe('saved work');
    } finally {
      await backend.close();
    }
  });

  it("keeps staging-shaped folders inside the team folder regardless of the install name", async () => {
    const backend = start();
    try {
      const own = put(home('shared', 'attachments', `punchlist-staging-${backend.installId}.${DEAD}-abc123`, 'work'));
      const other = put(home('shared', 'attachments', `punchlist-staging-other.${DEAD}-abc123`, 'work'));
      await startup.sweepAtStart({
        sharedPath: home('shared'), localPath: home('local'), workPath: home('work'),
        failures: backend.failures, clock: () => 'now', stop: new AbortController().signal,
      });
      expect(fs.readFileSync(own, 'utf8')).toBe('x');
      expect(fs.readFileSync(other, 'utf8')).toBe('x');
    } finally {
      await backend.close();
    }
  });

  it('writes down a leftover it cannot remove, with the real error, and still starts', async () => {
    const stuck = put(gone(home('local', 'index.json')));
    const cause = Object.assign(new Error('EBUSY: resource busy or locked'), {
      provider: 'test-provider', model: 'test-model',
    });
    const failure = new Error('Removing the working file', { cause });
    blockRemoval(stuck, Object.assign(failure, { code: 'EBUSY' }));
    const backend = start();
    try {
      const causes = () => backend.failures.read().map((line) => line.cause).join('\n');
      await vi.waitFor(() => expect(causes()).toContain(
        'test-provider (test-model): Removing the working file: EBUSY: resource busy or locked',
      ));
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

    await startup.sweepAtStart({
      localPath: home('local'),
      workPath: home('work'),
      sharedPath: home('shared'),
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
    await startup.sweepAtStart({
      localPath,
      workPath: home('work'),
      sharedPath: home('shared'),
      failures: { record: () => ok(undefined), read: () => [] },
      clock: () => '2026-01-01T00:00:00Z',
      stop: new AbortController().signal,
    });
    expect(fs.existsSync(ours)).toBe(false);
    expect(fs.existsSync(theirs)).toBe(true);
  });

  it.each(['shared', 'team-link'])('preserves a stale team journal through a completed sweep (%s)', async (binding) => {
    const team = binding === 'team-link' ? 'real-team' : binding;
    const bytes = 'An older team journal is not this install’s to clean up.';
    const theirs = put(gone(home(team, 'journal.jsonl')), bytes);
    const ours = put(gone(home('local', 'journal.jsonl')), 'A local abandoned staging journal.');
    if (binding === 'team-link') fs.symlinkSync(home(team), home(binding), 'junction');
    const sweep = vi.spyOn(startup, 'sweepAtStart');
    const backend = composeBackend({
      sharedPath: home(binding),
      localPath: home('local'),
      workPath: home('work'),
      label: 'This PC',
      user: () => 'adoe',
      service: new StandInService(),
    });
    try {
      expect(sweep).toHaveBeenCalledTimes(1);
      await sweep.mock.results[0].value;
      expect(fs.existsSync(ours)).toBe(false);
      expect(fs.readFileSync(theirs, 'utf8')).toBe(bytes);
    } finally {
      await backend.close();
    }
  });
});
