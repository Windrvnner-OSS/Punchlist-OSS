// @vitest-environment node
// The host's own log (the host process lifecycle plan): events in numbered files like the failure log, and a start
// file for what the host prints before its own code runs.
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { framedLine } from '../../src/backend/numberedLog';
import { hostEventLog, pruneStartFiles, startFileText } from '../../src/host/hostLog';
import { memoryFolder } from '../adapters/memoryFolder';

const temporary: string[] = [];
afterEach(() => {
  for (const folder of temporary.splice(0)) rmSync(folder, { recursive: true, force: true });
});
const scratch = () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'punchlist-hostlog-'));
  temporary.push(folder);
  return folder;
};
const lines = (folder: ReturnType<typeof memoryFolder>, name: string) =>
  (folder.files.get(name) ?? '').split('\n').filter(Boolean).map((line) => JSON.parse(line));

describe('the framed line', () => {
  it('starts and ends with a newline, so a torn line another process left stays apart', () => {
    expect(framedLine('{"a":1}')).toBe('\n{"a":1}\n');
  });
});

describe('the host event log', () => {
  it('holds events in memory until the host owns the endpoint, then writes them in order', () => {
    const folder = memoryFolder();
    const written: string[] = [];
    const log = hostEventLog({ folder, cap: () => 20_000, stderr: (text) => written.push(text), now: () => '2026-12-08T20:00:00Z' });
    log.event('start', { pid: 1 });
    log.event('ready');
    expect(folder.files.size).toBe(0);
    expect(written.join('')).toContain('"event":"start"');
    log.own();
    log.event('signal', { signal: 'SIGTERM' });
    expect(lines(folder, 'host.1.jsonl').map((line) => line.event)).toEqual(['start', 'ready', 'signal']);
    expect(lines(folder, 'host.1.jsonl')[2]).toMatchObject({ at: '2026-12-08T20:00:00Z', signal: 'SIGTERM' });
  });

  it('keeps the newest lines and drops the oldest at the cap, as the failure log does', () => {
    const folder = memoryFolder();
    const log = hostEventLog({ folder, cap: () => 2_000, stderr: () => undefined, now: () => 'now' });
    log.own();
    for (let n = 0; n < 200; n++) log.event('tick', { n, padding: 'x'.repeat(40) });
    const total = [...folder.files.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0);
    expect(total).toBeLessThanOrEqual(2_000);
    const last = Math.max(...[...folder.files.keys()].flatMap((name) => lines(folder, name).map((line) => line.n)));
    expect(last).toBe(199);
  });

  it('writes to stderr, and never throws, when the log cannot be written', () => {
    const written: string[] = [];
    const broken = { ...memoryFolder(), append: () => { throw new Error('read-only folder'); } };
    const log = hostEventLog({ folder: broken, cap: () => 20_000, stderr: (text) => written.push(text), now: () => 'now' });
    log.own();
    expect(() => log.event('stopTimeout', { step: 'reply drain' })).not.toThrow();
    expect(written.join('')).toContain('read-only folder');
    expect(written.join('')).toContain('reply drain');
  });
});

describe('the start files', () => {
  const startFile = (folder: string, name: string, text: string, ageSeconds: number) => {
    const file = path.join(folder, name);
    writeFileSync(file, text);
    const at = new Date(Date.now() - ageSeconds * 1000);
    utimesSync(file, at, at);
    return file;
  };
  const record = (pid: number) => `${JSON.stringify({ event: 'start', pid })}\n`;
  const alive = (pid: number) => pid === 111;

  it('deletes an empty file of a dead host and keeps a live host\'s file and its own', () => {
    const folder = scratch();
    startFile(folder, 'host-start.a.log', '', 50);
    startFile(folder, 'host-start.b.log', record(111), 40);
    startFile(folder, 'host-start.c.log', record(222), 30);
    const own = startFile(folder, 'host-start.d.log', '', 0);
    pruneStartFiles({ folder, cap: 1_000_000, alive, own });
    expect(readdirSync(folder).sort()).toEqual(['host-start.b.log', 'host-start.c.log', 'host-start.d.log']);
    expect(own).toContain('host-start.d.log');
  });

  it('deletes the oldest dead files beyond the cap and never a live one', () => {
    const folder = scratch();
    const text = (pid: number) => record(pid) + 'x'.repeat(400);
    startFile(folder, 'host-start.old.log', text(222), 90);
    startFile(folder, 'host-start.live.log', text(111), 80);
    startFile(folder, 'host-start.mid.log', text(333), 70);
    const own = startFile(folder, 'host-start.new.log', text(444), 0);
    pruneStartFiles({ folder, cap: 1_500, alive, own });
    expect(readdirSync(folder).sort()).toEqual(['host-start.live.log', 'host-start.mid.log', 'host-start.new.log']);
  });

  it('reads back a file\'s whole text for the launcher to quote', () => {
    const folder = scratch();
    const file = startFile(folder, 'host-start.e.log', 'Error: Cannot find module\n    at load\n', 0);
    expect(startFileText(file)).toBe('Error: Cannot find module\n    at load\n');
    expect(startFileText(path.join(folder, 'missing.log'))).toBe('');
  });
});
