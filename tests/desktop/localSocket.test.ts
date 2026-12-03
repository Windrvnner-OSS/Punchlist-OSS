import { execFileSync, fork, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createConnection, createServer, Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { listenLocal } from '../../src/host/localSocket';
// @ts-expect-error The fixture builder is a standalone JavaScript script.
import { buildSocketFixture } from '../../scripts/socket-test-build.mjs';

let root: string;
const children = new Set<ChildProcess>();
// A fixture's standard error, so a failed process explains itself in the test report.
const errors = new WeakMap<ChildProcess, string>();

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
  const child = fork(join(root, 'build', 'localSocketProcess.mjs'), args, { execArgv: [], silent: true });
  errors.set(child, '');
  child.stderr?.on('data', (chunk) => errors.set(child, errors.get(child) + String(chunk)));
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}

function message(child: ChildProcess): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const exited = (code: number | null) => {
      reject(new Error(`Socket fixture exited: ${code}\n${errors.get(child) ?? ''}`));
    };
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

test('measures plain Node lockfile recovery and verifies listener ownership', async () => {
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
  const outcomes = await Promise.all(recoverers.map(resume));
  console.info('Plain Node lockfile recovery outcomes:', outcomes);
  await Promise.all(recoverers.map(stop));
  await verifyStaleRecovery(endpoint);
}, 20_000);

test('a host survives clients that disconnect the moment they connect', async () => {
  const endpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\punchlist-abrupt-${randomUUID()}`
    : join(root, 'abrupt', 'host.sock');
  const host = start('host', endpoint);
  expect(await message(host)).toBe('listening');
  for (let attempt = 0; attempt < 300; attempt += 1) {
    createConnection(endpoint).once('error', () => undefined).once('connect', function destroyAtOnce(this: Socket) {
      this.destroy();
    });
  }
  const survivor = start('client', endpoint);
  expect(await message(survivor)).toBe('exchanged');
  expect(host.exitCode).toBeNull();
  await stop(survivor);
  await stop(host);
}, 30_000);

test('local socket supports two processes, rejects a competing listener and reconnects', async () => {
  const endpoint = process.platform === 'win32'
    ? `\\\\.\\pipe\\punchlist-test-${randomUUID()}`
    : join(root, 'private', 'host.sock');
  const linux = process.platform === 'linux';
  const host = start('host', endpoint, linux ? 'ownership' : undefined);
  if (linux) {
    expect(await message(host)).toBe('ownership held');
    const competitor = start('host', endpoint);
    expect(await message(competitor)).toBe('occupied');
    await expect(stat(endpoint)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await resume(host)).toBe('listening');
  } else {
    expect(await message(host)).toBe('listening');
  }

  if (linux) {
    expect((await stat(join(root, 'private'))).mode & 0o777).toBe(0o700);
    expect((await stat(endpoint)).mode & 0o777).toBe(0o600);
  }
  const competitor = start('host', endpoint);
  expect(await message(competitor)).toBe('occupied');
  const first = start('client', endpoint);
  const second = start('client', endpoint);
  expect(await Promise.all([message(first), message(second)])).toEqual(['exchanged', 'exchanged']);
  await stop(first);
  const replacement = start('client', endpoint);
  expect(await message(replacement)).toBe('exchanged');
  await stop(host);
  if (linux) {
    expect((await stat(endpoint)).isSocket()).toBe(true);
  }

  await verifyStaleRecovery(endpoint);
}, 30_000);

async function verifyStaleRecovery(endpoint: string) {
  const linux = process.platform === 'linux';
  const stale = linux ? await stat(endpoint) : undefined;
  const recoverers = [start('host', endpoint, 'recover'), start('host', endpoint, 'recover')];
  expect(await Promise.all(recoverers.map(message))).toEqual(['paused', 'paused']);
  const outcomes = await Promise.all(recoverers.map(resume));
  const winnerState = linux ? 'ownership held' : 'listening';
  expect(outcomes).toEqual(expect.arrayContaining([winnerState, 'occupied']));
  const winner = recoverers[outcomes.indexOf(winnerState)];
  if (stale) {
    expect((await stat(endpoint)).ino).toBe(stale.ino);
    expect(await resume(winner)).toBe('listening');
  }

  const recovered = linux ? await stat(endpoint) : undefined;
  const contender = start('host', endpoint, linux ? 'ownership' : undefined);
  expect(await message(contender)).toBe('occupied');
  if (recovered) {
    expect((await stat(endpoint)).ino).toBe(recovered.ino);
  }
  const reconnected = start('client', endpoint);
  expect(await message(reconnected)).toBe('exchanged');
  await stop(reconnected);
  await stop(winner);
}

// Registered only on Linux, so no skipped test is reported elsewhere (scripts/skipped-tests-allowance.json).
const linuxTest = process.platform === 'linux' ? test : () => undefined;

linuxTest('releases ownership when closing the endpoint fails', async () => {
  const endpoint = join(root, 'close-failure', 'host.sock');
  const listen = Server.prototype.listen;
  const servers: Server[] = [];
  const track = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: unknown[]) {
    servers.push(this);
    return Reflect.apply(listen, this, args);
  });
  const listener = await listenLocal(endpoint, (peer) => peer.destroy()).finally(() => track.mockRestore());
  try {
    const main = servers.find((server) => server.address() === endpoint);
    expect(main).toBeDefined();
    await new Promise<void>((resolve) => main?.close(() => resolve()));
    await expect(listener.close()).rejects.toMatchObject({ code: 'ERR_SERVER_NOT_RUNNING' });
    const replacement = await listenLocal(endpoint, (peer) => peer.destroy());
    await replacement.close();
  } finally {
    await Promise.all(servers.filter((server) => server.listening).map((server) => new Promise<void>((resolve) => {
      server.close(() => resolve());
    })));
  }
});

linuxTest('refuses a non-socket endpoint and releases ownership', async () => {
  const directory = await mkdtemp(join(root, 'non-socket-'));
  const endpoint = join(directory, 'host.sock');
  await writeFile(endpoint, 'keep this file');
  await expect(listenLocal(endpoint, (peer) => peer.destroy())).rejects.toThrow(/not a socket/);
  expect(await readFile(endpoint, 'utf8')).toBe('keep this file');
  await rm(endpoint);
  const replacement = await listenLocal(endpoint, (peer) => peer.destroy());
  await replacement.close();
});

linuxTest('refuses a 0755 or symlinked socket directory', async () => {
  const directory = join(root, 'public');
  await mkdir(directory);
  await chmod(directory, 0o755);
  await expect(listenLocal(join(directory, 'host.sock'), (peer) => peer.destroy())).rejects.toThrow(/0700/);
  await chmod(directory, 0o700);
  const link = join(root, 'linked');
  await symlink(directory, link);
  await expect(listenLocal(join(link, 'host.sock'), (peer) => peer.destroy())).rejects.toThrow(/0700/);
});

linuxTest('releases ownership when the endpoint bind fails', async () => {
  const endpoint = join(root, 'failed-listen', 'host.sock');
  const blocker = createServer();
  const listen = Server.prototype.listen;
  const intercept = vi.spyOn(Server.prototype, 'listen');
  intercept.mockImplementation(function (this: Server, ...args: unknown[]) {
    if (args[0] === endpoint) {
      // Bind after the stale probe so the real endpoint listen fails with EADDRINUSE.
      listen.call(blocker, endpoint);
    }
    return Reflect.apply(listen, this, args);
  });
  try {
    await expect(listenLocal(endpoint, (peer) => peer.destroy())).rejects.toMatchObject({ code: 'EADDRINUSE' });
    expect(blocker.listening).toBe(true);
    expect((await stat(endpoint)).isSocket()).toBe(true);
  } finally {
    intercept.mockRestore();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
  const replacement = await listenLocal(endpoint, (peer) => peer.destroy());
  await replacement.close();
});

// Windows PowerShell started from another shell can inherit a module path it cannot load cmdlets from.
function windowsPowerShellEnv() {
  const { PSModulePath: _ignored, ...env } = process.env;
  return env;
}

function windowsPipeCheck(script: string) {
  return async () => {
    const endpoint = `\\\\.\\pipe\\punchlist-access-${randomUUID()}`;
    const host = start('host', endpoint);
    try {
      expect(await message(host)).toBe('listening');
      execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-File', script, win32.basename(endpoint),
      ], { stdio: 'inherit', timeout: 25_000, env: windowsPowerShellEnv() });
    } finally {
      await stop(host);
    }
  };
}

// #1739: Connecting through the computer's own name goes through the SMB server, as a remote client does. A control
// pipe that accepts remote clients must connect that way, so a denial for the host pipe is not an unreachable path.
async function remoteAccessCheck() {
  const computer = process.env.COMPUTERNAME ?? '';
  const control = `punchlist-control-${randomUUID()}`;
  const probe = (name: string, ...flags: string[]) => execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-File', 'tests/desktop/localSocketAccess.ps1',
    '-ComputerName', computer, '-Name', name, ...flags,
  ], { stdio: 'inherit', timeout: 25_000, env: windowsPowerShellEnv() });
  const listen = (name: string, ...flags: string[]) => spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-File', 'tests/desktop/localSocketAccess.ps1',
    '-Name', name, '-Control', ...flags,
  ], { env: windowsPowerShellEnv(), stdio: ['pipe', 'pipe', 'inherit'] });
  const rejecting = `punchlist-reject-${randomUUID()}`;
  const listeners = [listen(control), listen(rejecting, '-RejectRemote')];
  try {
    await Promise.all(listeners.map((one) => new Promise((listening) => one.stdout.once('data', listening))));
    probe(control);
    // The path must refuse a pipe that is known to reject remote clients, or a denial below proves nothing.
    probe(rejecting, '-ExpectDenied');
    const endpoint = `\\\\.\\pipe\\punchlist-remote-${randomUUID()}`;
    const host = start('host', endpoint);
    try {
      expect(await message(host)).toBe('listening');
      probe(win32.basename(endpoint), '-ExpectDenied');
    } finally {
      await stop(host);
    }
  } finally {
    for (const one of listeners) {
      one.stdin.write('\n');
      one.kill();
    }
  }
}

if (process.platform === 'win32') {
  if (process.env.PUNCHLIST_SOCKET_SMB_LOOPBACK === '1') {
    test('live Windows pipe refuses a remote client that a control pipe accepts', remoteAccessCheck, 60_000);
  }
  test('live Windows pipe explicitly allows only the current user',
    windowsPipeCheck('tests/desktop/localSocketAcl.ps1'), 30_000);
  if (process.env.PUNCHLIST_SOCKET_ALT_USER === '1') {
    test('live Windows pipe denies a different local user',
      windowsPipeCheck('tests/desktop/localSocketOtherUser.ps1'), 30_000);
  }
}
