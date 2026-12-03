import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
// @ts-expect-error The fixture builder is a standalone JavaScript script.
import { buildSocketFixture } from '../../scripts/socket-test-build.mjs';

let root: string;
const children = new Set<ChildProcess>();

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'pl-socket-'));
  await buildSocketFixture(join(root, 'build'));
}, 30_000);

afterAll(async () => {
  await Promise.all([...children].map(stop));
  await rm(root, { recursive: true, force: true });
});

function start(role: string, endpoint: string, barrier?: string) {
  const args = barrier ? [role, endpoint, barrier] : [role, endpoint];
  const child = fork(join(root, 'build', 'localSocketProcess.mjs'), args, { execArgv: [] });
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}

function message(child: ChildProcess): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const exited = (code: number | null) => reject(new Error(`Socket fixture exited: ${code}`));
    child.once('exit', exited);
    child.once('message', (value: unknown) => {
      child.off('exit', exited);
      resolve(value);
    });
  });
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

function resume(child: ChildProcess): Promise<unknown> {
  const next = message(child);
  child.send('go');
  return next;
}

test('a plain Node connect probe and lockfile cannot safely choose a stale owner', async () => {
  const endpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\punchlist-probe-${randomUUID()}`
    : join(root, 'probe.sock');
  const lock = join(root, 'probe.lock');
  const owner = start('lock-owner', endpoint, lock);
  expect(await message(owner)).toBe('lock held');

  const paused = start('lock-probe', endpoint, lock);
  expect(await message(paused)).toBe('absent');
  await stop(paused);
  expect(await resume(owner)).toBe('listening');

  const live = start('lock-probe', endpoint, lock);
  expect(await message(live)).toBe('live');
  await stop(live);
  await stop(owner);

  const recoverers = [start('lock-probe', endpoint, lock), start('lock-probe', endpoint, lock)];
  expect(await Promise.all(recoverers.map(message))).toEqual(['absent', 'absent']);
  for (const recoverer of recoverers) {
    expect(await resume(recoverer)).toBe('replaced lock');
  }
  await Promise.all(recoverers.map(stop));
}, 20_000);

test('local socket supports two processes, rejects a competing listener and reconnects', async () => {
  const endpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\punchlist-test-${randomUUID()}`
    : join(root, 'private', 'host.sock');
  const paused = start('host', endpoint, 'pause');
  expect(await message(paused)).toBe('paused');
  const host = start('host', endpoint);
  expect(await message(host)).toBe('listening');
  expect(await resume(paused)).toBe('occupied');

  if (process.platform !== 'win32') {
    expect((await stat(join(root, 'private'))).mode & 0o777).toBe(0o700);
    expect((await stat(endpoint)).mode & 0o777).toBe(0o600);
  }
  const first = start('client', endpoint);
  const second = start('client', endpoint);
  expect(await Promise.all([message(first), message(second)])).toEqual(['exchanged', 'exchanged']);
  await stop(first);
  const replacement = start('client', endpoint);
  expect(await message(replacement)).toBe('exchanged');
  await stop(host);
  if (process.platform !== 'win32') {
    expect((await stat(endpoint)).isSocket()).toBe(true);
  }

  const recoverers = [start('host', endpoint, 'pause'), start('host', endpoint, 'pause')];
  expect(await Promise.all(recoverers.map(message))).toEqual(['paused', 'paused']);
  const outcomes = recoverers.map(message);
  for (const child of recoverers) {
    child.send('go');
  }
  expect((await Promise.all(outcomes)).sort()).toEqual(['listening', 'occupied']);
  const reconnected = start('client', endpoint);
  expect(await message(reconnected)).toBe('exchanged');
}, 30_000);

function windowsPipeCheck(script: string) {
  return async () => {
    const endpoint = `\\\\.\\pipe\\punchlist-access-${randomUUID()}`;
    const host = start('host', endpoint);
    try {
      expect(await message(host)).toBe('listening');
      execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-File', script, win32.basename(endpoint),
      ], { stdio: 'inherit', timeout: 25_000 });
    } finally {
      await stop(host);
    }
  };
}

if (process.platform === 'win32') {
  test('live Windows pipe explicitly allows only the current user',
    windowsPipeCheck('tests/desktop/localSocketAcl.ps1'), 30_000);
  if (process.env.PUNCHLIST_SOCKET_ALT_USER === '1') {
    test('live Windows pipe denies a different local user',
      windowsPipeCheck('tests/desktop/localSocketOtherUser.ps1'), 30_000);
  }
}
