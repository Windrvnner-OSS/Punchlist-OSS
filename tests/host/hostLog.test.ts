// @vitest-environment node
// The host's own log (the host process lifecycle): one file per host start, with the host's events as JSON lines.
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fail, ok, type Failure } from '../../src/domain/result';
import { processTimeout } from '../deadlines';
import { processDeadlines } from '../setup/processDeadlines';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { makeZombie } from '../backend/zombieProcess';
import {
  beginHostLog, clearStarting, hostEventLog, hostLogText, markStarting, pruneHostLogs, reportFolderSwitch,
  startFailureText, wedgedStart,
} from '../../src/host/hostLog';

vi.mock('node:fs', async (actual) => {
  const fs = await actual<typeof import('node:fs')>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

const temporary: string[] = [];
afterEach(() => {
  for (const folder of temporary.splice(0)) rmSync(folder, { recursive: true, force: true });
}, processTimeout);
const scratch = () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'punchlist-hostlog-'));
  temporary.push(folder);
  return folder;
};

describe('the host event log', () => {
  it('writes each event as one JSON line with the time, the name and the detail', () => {
    const written: string[] = [];
    const log = hostEventLog({ stderr: (text) => written.push(text), now: () => '2026-12-08T20:00:00Z' });
    log.event('signal', { signal: 'SIGTERM', phase: 'ready' });
    expect(written).toEqual(['{"at":"2026-12-08T20:00:00Z","event":"signal","signal":"SIGTERM","phase":"ready"}\n']);
  });
});

describe('the host log files', () => {
  const logFile = (folder: string, name: string, text: string, ageSeconds: number) => {
    const file = path.join(folder, name);
    writeFileSync(file, text);
    const at = new Date(Date.now() - ageSeconds * 1000);
    utimesSync(file, at, at);
    return file;
  };
  const record = (pid: number) => `${JSON.stringify({ event: 'start', pid })}\n`;
  const alive = (pid: number) => pid === 111;
  const startingMs = 10_000;

  it('opens a new file for each start and keeps the folder it is in', () => {
    const folder = scratch();
    const first = beginHostLog(folder, 1_000_000, 10_000);
    const second = beginHostLog(folder, 1_000_000, 10_000);
    expect(first.file).not.toBe(second.file);
    expect(first.folder).toBe(folder);
    // The first file is young and holds no pid yet, so it may be a host another launcher is starting: it stays
    expect(readdirSync(folder).filter((name) => name.endsWith('.log'))).toHaveLength(2);
  }, processTimeout);

  it('deletes the file of an ended host not yet collected', async () => {
    // Only Linux keeps an ended process visible until its parent collects it, and a skipped test needs an allowance
    if (process.platform !== 'linux') return;
    const folder = scratch();
    const zombie = await makeZombie();
    const ended = logFile(folder, 'host.z.log', record(zombie.pid), 40);
    beginHostLog(folder, 1, 10_000);
    expect(existsSync(ended)).toBe(false);
    await zombie.reap();
  }, processTimeout);

  it('deletes an empty file of a dead host and keeps a live host\'s file and its own', () => {
    const folder = scratch();
    logFile(folder, 'host.a.log', '', 50);
    logFile(folder, 'host.young.log', '', 2);
    logFile(folder, 'host.b.log', record(111), 40);
    logFile(folder, 'host.c.log', record(222), 30);
    const own = logFile(folder, 'host.d.log', '', 0);
    pruneHostLogs({ folder, cap: 1_000_000, alive, startingMs, own });
    expect(readdirSync(folder).sort()).toEqual(['host.b.log', 'host.c.log', 'host.d.log', 'host.young.log']);
  }, processTimeout);

  it('deletes the oldest dead files beyond the cap and never a live one', () => {
    const folder = scratch();
    const text = (pid: number) => record(pid) + 'x'.repeat(400);
    logFile(folder, 'host.old.log', text(222), 90);
    logFile(folder, 'host.live.log', text(111), 80);
    logFile(folder, 'host.mid.log', text(333), 70);
    const own = logFile(folder, 'host.new.log', text(444), 0);
    pruneHostLogs({ folder, cap: 500, alive, startingMs, own });
    expect(readdirSync(folder).sort()).toEqual(['host.live.log', 'host.mid.log', 'host.new.log']);
  }, processTimeout);

  it('never deletes a log it cannot read as a dead host\'s', () => {
    const folder = scratch();
    // stat works on a directory but reading it fails, so the file's host is unknown, not gone
    mkdirSync(path.join(folder, 'host.unreadable.log'));
    const at = new Date(Date.now() - 60_000);
    utimesSync(path.join(folder, 'host.unreadable.log'), at, at);
    const own = logFile(folder, 'host.own.log', '', 0);
    const noted: string[] = [];
    installErrorNotes(({ what }) => noted.push(what));
    try {
      pruneHostLogs({ folder, cap: 1, alive, startingMs, own });
    } finally {
      installErrorNotes(undefined);
    }
    expect(noted.filter((what) => what.includes('cannot be deleted'))).toEqual([]);
    expect(noted.some((what) => what.includes('cannot be read'))).toBe(true);
  }, processTimeout);

  it('survives a file another launcher deleted between the listing and the read', () => {
    const folder = scratch();
    symlinkSync(path.join(folder, 'nowhere'), path.join(folder, 'host.gone.log'));
    const own = logFile(folder, 'host.own.log', '', 0);
    expect(() => pruneHostLogs({ folder, cap: 1_000_000, alive, startingMs, own })).not.toThrow();
  }, processTimeout);

  it('says why a log cannot be read instead of showing it as empty', () => {
    const folder = scratch();
    expect(hostLogText(folder)).toMatch(/could not read.*EISDIR/);
  }, processTimeout);

  it('quotes a start failure with what the host wrote and where its logs are', () => {
    const folder = scratch();
    const file = logFile(folder, 'host.e.log', 'Error: Cannot find module\n    at load\n', 0);
    const text = startFailureText({ file, fd: -1, folder }, 'Host disconnected during startup');
    expect(text).toContain('Host disconnected during startup');
    expect(text).toContain('Error: Cannot find module');
    expect(text).toContain(folder);
    expect(hostLogText(path.join(folder, 'missing.log'))).toBe('');
  }, processTimeout);
});

describe('a start that never became ready', () => {
  const now = new Date('2026-12-08T20:10:00Z');
  const setup = () => {
    const folder = scratch();
    mkdirSync(folder, { recursive: true });
    return folder;
  };

  it('is named once it is past its start time and its process is alive', () => {
    const folder = setup();
    markStarting(folder, new Date('2026-12-08T20:00:00Z'));
    expect(wedgedStart(folder, now, 60_000, () => true)).toMatchObject({ pid: process.pid });
  }, processTimeout);

  it('is not named while young, once its process is gone, or once the host is ready', () => {
    const folder = setup();
    markStarting(folder, new Date('2026-12-08T20:09:30Z'));
    expect(wedgedStart(folder, now, 60_000, () => true)).toBeNull();
    markStarting(folder, new Date('2026-12-08T20:00:00Z'));
    expect(wedgedStart(folder, now, 60_000, () => false)).toBeNull();
    clearStarting(folder, process.pid);
    expect(wedgedStart(folder, now, 60_000, () => true)).toBeNull();
  }, processTimeout);

  it('is cleared only by the host that wrote it, and a replacement host keeps its own mark', () => {
    const folder = setup();
    markStarting(folder, new Date('2026-12-08T20:00:00Z'), 111, 'S');
    markStarting(folder, new Date('2026-12-08T20:00:00Z'), 222, 'S');
    clearStarting(folder, 111);
    expect(wedgedStart(folder, now, 60_000, () => true, () => 'S')).toMatchObject({ pid: 222, start: 'S' });
  }, processTimeout);

  it('defers stale inference until all live start marks can be read', () => {
    const folder = setup();
    const old = new Date('2026-12-08T20:00:00Z');
    markStarting(folder, old, 111, 'first');
    markStarting(folder, old, 222, 'second');
    const denied = Object.assign(new Error('permission denied', { cause: 'mark read refused' }), { code: 'EACCES' });
    vi.mocked(readFileSync).mockImplementationOnce(() => { throw denied; });
    const notes: string[] = [];
    installErrorNotes(({ text }) => notes.push(text));
    const startOf = vi.fn(() => 'second');
    try {
      expect(wedgedStart(folder, now, 60_000, () => true, startOf)).toBeNull();
      expect(startOf).not.toHaveBeenCalled();
      expect(readdirSync(folder).sort()).toEqual(['host.starting.111.json', 'host.starting.222.json']);
      expect(notes).toEqual([expect.stringContaining('permission denied: mark read refused')]);
      expect(wedgedStart(folder, now, 60_000, () => true, startOf)).toEqual({ pid: 222, start: 'second' });
    } finally {
      installErrorNotes(undefined);
    }
  }, processTimeout);

  it('is not named when its pid now belongs to another process, and its mark is dropped', () => {
    const folder = setup();
    markStarting(folder, new Date('2026-12-08T20:00:00Z'), 444, 'started-at-A');
    expect(wedgedStart(folder, now, 60_000, () => true, () => 'started-at-B')).toBeNull();
    expect(readdirSync(folder).filter((name) => name.startsWith('host.starting'))).toEqual([]);
  }, processTimeout);

  it('is named when the pid still has the start time the host recorded', () => {
    const folder = setup();
    markStarting(folder, new Date('2026-12-08T20:00:00Z'), 555, 'started-at-A');
    expect(wedgedStart(folder, now, 60_000, () => true, () => 'started-at-A')).toMatchObject({ pid: 555 });
  }, processTimeout);

  it('is never named when either start time is unknown', () => {
    const folder = setup();
    markStarting(folder, new Date('2026-12-08T20:00:00Z'), 666, null);
    expect(wedgedStart(folder, now, 60_000, () => true, () => 'started-at-A')).toBeNull();
    markStarting(folder, new Date('2026-12-08T20:00:00Z'), 667, 'started-at-A');
    expect(wedgedStart(folder, now, 60_000, () => true, () => null)).toBeNull();
  }, processTimeout);

  it('forgets the mark of a host that is gone', () => {
    const folder = setup();
    markStarting(folder, new Date('2026-12-08T20:00:00Z'), 333);
    expect(wedgedStart(folder, now, 60_000, () => false)).toBeNull();
    expect(readdirSync(folder).filter((name) => name.startsWith('host.starting'))).toEqual([]);
  }, processTimeout);
});

it('logs successful switches and preserves the entire failure', () => {
  const lines: string[] = [];
  const at = '2026-01-01T00:00:00Z';
  const log = hostEventLog({ stderr: (line) => lines.push(line), now: () => at });
  const error: Failure = { kind: 'failed', message: 'Cannot switch folders', reason: 'busy', cause: 'Still saving' };
  reportFolderSwitch(log, { switchResult: ok(undefined) });
  reportFolderSwitch(log, { switchResult: fail(error) });
  expect(lines.map((line) => JSON.parse(line))).toEqual([
    { at, event: 'folderSwitched' },
    { at, event: 'folderSwitchFailed', error },
  ]);
});

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
