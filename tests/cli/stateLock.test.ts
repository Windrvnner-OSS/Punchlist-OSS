// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { ok } from '../../src/domain/result';
import { withStateLock } from '../../src/cli/stateLock';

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
  mkdirSync(lock);
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  expect(withStateLock(lock, () => ok('ran'))).toEqual({ ok: true, value: 'ran' });
});
