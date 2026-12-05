// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { ok } from '../../src/domain/result';
import { observeStale, recoverStale, withStateLock } from '../../src/cli/stateLock';

/** A lock a crashed run left: old, and owned by a process that is not running. */
function abandon(lock: string) {
  mkdirSync(lock);
  writeFileSync(path.join(lock, 'owner'), '999999999:dead');
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
}
const lockIn = () => path.join(mkdtempSync(path.join(tmpdir(), 'cli-lock-')), 'cli.lock');

test('the lock is held while the change runs and released after it, even when it throws', () => {
  const lock = lockIn();
  expect(withStateLock(lock, () => ok(existsSync(lock)))).toEqual({ ok: true, value: true });
  expect(existsSync(lock)).toBe(false);
  expect(() => withStateLock(lock, () => { throw new Error('boom'); })).toThrow('boom');
  expect(existsSync(lock)).toBe(false);
});

test('a lock another run holds makes this one wait, then give up without changing anything', () => {
  const lock = lockIn();
  mkdirSync(lock);
  let ran = false;
  const result = withStateLock(lock, () => { ran = true; return ok(1); }, 50);
  expect(result).toMatchObject({ ok: false, error: { reason: 'unavailable' } });
  expect(ran).toBe(false);
  expect(existsSync(lock)).toBe(true);
});

test('a lock left by a crashed run is broken once it is old', () => {
  const lock = lockIn();
  abandon(lock);
  expect(withStateLock(lock, () => ok('ran'))).toEqual({ ok: true, value: 'ran' });
});

test('only one of two runs that saw an abandoned lock takes it, and the other leaves the new lock alone', () => {
  const lock = lockIn();
  abandon(lock);
  const first = observeStale(lock)!;
  const second = observeStale(lock)!;
  expect(first).toBeDefined();
  recoverStale(lock, first);
  expect(existsSync(lock)).toBe(false);
  mkdirSync(lock);
  writeFileSync(path.join(lock, 'owner'), `${process.pid}:fresh`);
  recoverStale(lock, second);
  expect(readFileSync(path.join(lock, 'owner'), 'utf8')).toBe(`${process.pid}:fresh`);
});

test('an old lock whose owner is still running is not abandoned', () => {
  const lock = lockIn();
  abandon(lock);
  writeFileSync(path.join(lock, 'owner'), `${process.pid}:alive`);
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  expect(observeStale(lock)).toBeUndefined();
});
