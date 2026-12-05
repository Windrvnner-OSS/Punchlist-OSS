// @vitest-environment node
import childProcess, { type ChildProcess } from 'node:child_process';
import { EventEmitter, on, once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { build, type Plugin } from 'vite';
import { composeBackend } from '../../src/backend/compose';
import { StandInService } from '../../src/backend/service';
import { checkControl, control, type Control } from '../../src/control';
import { saveSharedFolder } from '../../src/host/folderKeeper';
import { resolveInstall } from '../../src/host/install';
import { connectLocal, listenLocal } from '../../src/host/localSocket';
import { ownershipEndpoint } from '../../src/host/ownership';
import { readFrames, WIRE_VERSION, writeFrame } from '../../src/host/socketFrames';
import { resultValue } from '../../src/domain/result';
import type { connectOrStart } from '../../src/host/connect';
import { normalizeFixtureSource } from './fixtureSource';

// @ts-expect-error The builder is a standalone JavaScript script.
import { buildHost } from '../../scripts/host-build.mjs';
import { processTimeout } from './hostLifecycleHarness';

test('checks outside access as a rebuild-time Boolean', () => {
  expect(control.host.outsideAccess).toBe(false);
  for (const outsideAccess of [false, true]) {
    expect(checkControl({ ...control, host: { ...control.host, outsideAccess } })).toEqual([]);
  }
  for (const outsideAccess of [undefined, 'true']) {
    const values = { ...control, host: { ...control.host, outsideAccess } } as unknown as Control;
    expect(checkControl(values)).toEqual([expect.stringMatching(/^host\.outsideAccess /)]);
  }
});

const roots: string[] = [];
const endpoints: string[] = [];
const children: ChildProcess[] = [];
const opened = new Map<ChildProcess, number>();
const unavailable = { ok: false, error: { kind: 'rejected', reason: 'unavailable' } };
const busy = { ok: false, error: { kind: 'rejected', reason: 'busy' } };
let output: string;
let enabled: typeof connectOrStart;
let disabled: typeof connectOrStart;
let barrier = false;
let onHeld: ((child: ChildProcess) => void) | undefined;
let beforeOwnership: ((child: ChildProcess) => void) | undefined;
let requestHeld: (() => void) | undefined;
let badBootstrap = false;

function instrument(outside: boolean): Plugin {
  return {
    name: 'test-host',
    enforce: 'pre',
    transform(source, id) {
      if (outside && id.endsWith('/src/control.ts')) {
        expect(source.match(/outsideAccess = flag\(false/g)).toHaveLength(1);
        return source.replace('outsideAccess = flag(false', 'outsideAccess = flag(true');
      }
      if (id.endsWith('/src/host/main.ts')) {
        source = normalizeFixtureSource(source);
        const anchors = [
          'const { value: host, owner }', 'await startOwned(install, async () => {',
          'if (control.host.outsideAccess) accept =', 'const { id, method, payload, bytes } = frame;', 'process.send(local,',
        ];
        for (const anchor of anchors) expect(source.split(anchor)).toHaveLength(2);
        return source.replace(anchors[0], `
          let failSetup = false;
          if (process.env.PUNCHLIST_TEST_RACE) {
            const release = new Promise((resolve) => process.once('message', resolve));
            process.send('before ownership');
            await release;
          }
          const { value: host, owner }
        `).replace('await startOwned(install, async () => {', `
          await startOwned(install, async () => {
          if (process.env.PUNCHLIST_TEST_BARRIER) {
            const release = new Promise((resolve) => process.once('message', resolve));
            process.send('held');
            failSetup = await release === 'fail setup';
          }
        `).replace('if (control.host.outsideAccess) accept =', `
          process.send('opened');
          if (failSetup) throw new Error('Post-ownership setup failed');
          if (control.host.outsideAccess) accept =
        `)
          .replace('const { id, method, payload, bytes } = frame;', `
            const { id, method, payload, bytes } = frame;
            if (process.env.PUNCHLIST_TEST_DROP && method === 'catalog.dispatch') {
              process.send('request held');
              return ok(undefined);
            }
          `).replace('process.send(local,', `process.send(
            process.env.PUNCHLIST_TEST_BAD_BOOTSTRAP ? { ...local, version: local.version + 1 } : local,
          `);
      }
    },
  };
}

async function buildPair(name: string, outside: boolean) {
  const outDir = path.join(output, name);
  const plugins = [instrument(outside)];
  await buildHost(outDir, plugins);
  await build({
    configFile: false,
    envDir: false,
    logLevel: 'warn',
    publicDir: false,
    plugins,
    build: {
      outDir,
      emptyOutDir: false,
      target: 'node22',
      ssr: 'src/host/connect.ts',
      rollupOptions: { output: { entryFileNames: 'connect.mjs' } },
    },
  });
  const { pathToFileURL } = await import('node:url');
  return (await import(/* @vite-ignore */ pathToFileURL(path.join(outDir, 'connect.mjs')).href)).connectOrStart;
}

beforeAll(async () => {
  await fs.mkdir('out', { recursive: true });
  output = await fs.mkdtemp(path.resolve('out/host-connect-'));
  enabled = await buildPair('enabled', true);
  disabled = await buildPair('disabled', false);
}, 60_000);

afterAll(async () => {
  if (output) await fs.rm(output, { recursive: true, force: true });
});

async function reap(child: ChildProcess, signal?: NodeJS.Signals) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  if (signal) child.kill(signal);
  await exited;
}

afterEach(async () => {
  vi.restoreAllMocks();
  barrier = false;
  onHeld = undefined;
  beforeOwnership = undefined;
  requestHeld = undefined;
  badBootstrap = false;
  await Promise.all(children.splice(0).map((child) => reap(child, 'SIGKILL')));
  opened.clear();
  if (process.platform !== 'win32') {
    for (const endpoint of endpoints) await fs.rm(path.dirname(endpoint), { recursive: true, force: true });
  }
  endpoints.length = 0;
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

function observeLaunch() {
  const fork = childProcess.fork;
  return vi.spyOn(childProcess, 'fork').mockImplementation((file, args, options) => {
    const child = fork(file, args, {
      ...options,
      env: {
        ...process.env,
        ...(barrier ? { PUNCHLIST_TEST_BARRIER: '1' } : {}),
        ...(beforeOwnership ? { PUNCHLIST_TEST_RACE: '1' } : {}),
        ...(requestHeld ? { PUNCHLIST_TEST_DROP: '1' } : {}),
        ...(badBootstrap ? { PUNCHLIST_TEST_BAD_BOOTSTRAP: '1' } : {}),
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    children.push(child);
    child.stderr?.on('data', (chunk) => process.stderr.write(chunk));
    child.on('message', (message) => {
      if (message === 'before ownership') beforeOwnership?.(child);
      if (message === 'held') onHeld?.(child);
      if (message === 'request held') requestHeld?.();
      if (message === 'opened') opened.set(child, (opened.get(child) ?? 0) + 1);
    });
    return child;
  });
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'punchlist-connect-'));
  roots.push(root);
  const soffice = path.join(root, process.platform === 'win32' ? 'soffice.exe' : 'soffice');
  await fs.writeFile(soffice, '');
  const shared = path.join(root, 'shared');
  await fs.mkdir(shared);
  const install = { ...resolveInstall({ appData: root, env: {} }), soffice: () => soffice };
  const endpoint = await ownershipEndpoint(install);
  endpoints.push(endpoint);
  const { localPath } = install.places();
  return { install, endpoint, shared, localPath };
}

test('attaches before reading prerequisites and keeps one epoch', async () => {
  const spawn = observeLaunch();
  const { install, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const first = resultValue(await enabled(install));
  const probe = vi.fn(() => { throw new Error('preflight ran'); });
  const attach = () => enabled({ ...install, places: probe, soffice: probe });
  const second = resultValue(await attach());
  expect(second).toMatchObject({ installId: first.installId, epoch: first.epoch });
  expect(probe).not.toHaveBeenCalled();
  expect(spawn).toHaveBeenCalledTimes(1);
  expect([...opened.values()]).toEqual([1]);
  expect(await disabled(install)).toMatchObject(unavailable);
  await first.close();
  await second.close();
  const third = resultValue(await attach());
  expect(third.epoch).toBe(first.epoch);
  await third.close();
  await reap(children[0], 'SIGKILL');
  const replacement = resultValue(await enabled(install));
  expect(replacement.installId).toBe(first.installId);
  expect(replacement.epoch).not.toBe(first.epoch);
  await replacement.close();
}, processTimeout);

test('unreadable saved settings refuse setup and a valid folder starts normally', async () => {
  const spawn = observeLaunch();
  const { install, shared, localPath } = await fixture();
  const settings = path.join(localPath, 'settings.json');
  await fs.mkdir(localPath, { recursive: true });
  await fs.writeFile(settings, '{');
  expect(await enabled(install)).toMatchObject({ ok: false, error: { kind: 'failed' } });
  expect(await fs.readFile(settings, 'utf8')).toBe('{');
  expect(spawn.mock.calls[0][1]).toEqual([install.home, install.soffice(), 'setup']);
  expect(opened.size).toBe(0);
  await fs.unlink(settings);
  saveSharedFolder(localPath, shared);
  await resultValue(await enabled(install)).close();
  expect(spawn.mock.calls[1][1]).toEqual([install.home, install.soffice()]);
}, processTimeout);

test('a missing folder, a non-folder or missing Office is refused without launching', async () => {
  const spawn = observeLaunch();
  const { install, shared, localPath } = await fixture();
  const absent = path.join(shared, 'absent');
  saveSharedFolder(localPath, absent);
  expect(await enabled(install)).toMatchObject(unavailable);
  await fs.writeFile(absent, '');
  expect(await enabled(install)).toMatchObject(unavailable);
  saveSharedFolder(localPath, shared);
  expect(await enabled({ ...install, soffice: () => null })).toMatchObject({
    ok: false,
    error: { message: 'Install LibreOffice and check that any saved Punchlist folder can be opened.' },
  });
  expect(spawn).not.toHaveBeenCalled();
  expect(opened.size).toBe(0);
  expect(install.places().sharedPath).toBe(shared);
}, processTimeout);

test.each(['version', 'install ID'])('incompatible live peer blocks another start (%s)', async (field) => {
  const spawn = observeLaunch();
  const { install, endpoint } = await fixture();
  const listener = await listenLocal(endpoint, (peer) => {
    peer.resume();
    const hello = {
      kind: 'hello',
      version: field === 'version' ? WIRE_VERSION + 1 : WIRE_VERSION,
      installId: field === 'install ID' ? 'wrong' : endpoint.match(/[a-f0-9]{64}/)![0],
      epoch: 'epoch',
    } as const;
    void writeFrame(peer, hello).catch(() => peer.destroy());
  });
  try {
    expect(await enabled(install)).toMatchObject(unavailable);
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    await listener.close();
  }
}, processTimeout);

test('racing starters compose one backend', async () => {
  const spawn = observeLaunch();
  const { install, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  barrier = true;
  const held = new Promise<ChildProcess>((resolve) => { onHeld = resolve; });
  const starting = enabled(install);
  const child = await held;
  try {
    expect(await enabled(install)).toMatchObject(busy);
    expect(await disabled(install)).toMatchObject(unavailable);
  } finally {
    child.send('release');
  }
  const first = resultValue(await starting);
  const second = resultValue(await enabled(install));
  expect(second.epoch).toBe(first.epoch);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect([...opened.values()]).toEqual([1]);
  await first.close();
  await second.close();
}, processTimeout);

test('clean EOF before hello reports busy without starting a host', async () => {
  const spawn = observeLaunch();
  const { install, endpoint, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const listener = await listenLocal(endpoint, (peer) => {
    peer.resume();
    peer.end();
  });
  try {
    expect(await enabled(install)).toMatchObject(busy);
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    await listener.close();
  }
}, processTimeout);

test('a spawned contender loses ownership without composing', async () => {
  const spawn = observeLaunch();
  const { install, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const contenders: ChildProcess[] = [];
  const ready = new Promise<void>((resolve) => {
    beforeOwnership = (child) => {
      contenders.push(child);
      if (contenders.length === 2) resolve();
    };
  });
  barrier = true;
  const held = new Promise<ChildProcess>((resolve) => { onHeld = resolve; });
  const attempts = [enabled(install), enabled(install)];
  await ready;
  for (const child of contenders) child.send('release');
  const owner = await held;
  try {
    expect(await Promise.race(attempts)).toMatchObject(busy);
    expect(opened.size).toBe(0);
  } finally {
    owner.send('release');
  }
  const results = await Promise.all(attempts);
  const connections = results.flatMap((result) => result.ok ? [result.value] : []);
  expect(connections).toHaveLength(1);
  expect(spawn).toHaveBeenCalledTimes(2);
  expect([...opened.values()]).toEqual([1]);
  for (const connection of connections) await connection.close();
}, processTimeout);

test('fatal startup releases ownership for a new start', async () => {
  observeLaunch();
  const { install, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const backend = composeBackend({
    sharedPath: shared, localPath, workPath: install.places().workPath, label: 'Fixture',
    user: () => 'Fixture', service: new StandInService(() => '', 'Fixture'),
  });
  await backend.close();
  const blocked = path.join(localPath, `ops-${backend.installId}.json`);
  await fs.mkdir(blocked);
  expect(await enabled(install)).toMatchObject({ ok: false, error: { kind: 'failed' } });
  await fs.rmdir(blocked);
  await resultValue(await enabled(install)).close();
}, processTimeout);

function bootstrap(name: 'enabled' | 'disabled', home: string, soffice: string) {
  const child = childProcess.fork(path.join(output, name, 'host.mjs'), [home, soffice], {
    execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  if (!children.includes(child)) children.push(child);
  return child;
}

async function helloFrom(child: EventEmitter) {
  // IPC may deliver progress and hello together. Keep listening while the earlier message is handled.
  for await (const [message] of on(child, 'message', { close: ['exit'] })) {
    if (message?.kind === 'hello') return message;
    if (message?.kind === 'startupFailed') throw new Error(message.message);
  }
  throw new Error('Host exited during bootstrap');
}

test('bootstrap receives hello even when IPC delivers it together with progress', async () => {
  const child = new EventEmitter();
  const greeting = helloFrom(child);
  const hello = { kind: 'hello' };
  child.emit('message', 'opened');
  child.emit('message', hello);
  child.emit('exit');
  await expect(greeting).resolves.toBe(hello);
});

test('outside access off refuses launch and denies live socket peers without releasing ownership', async () => {
  const spawn = observeLaunch();
  const { install, endpoint, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  expect(await disabled(install)).toMatchObject(unavailable);
  expect(spawn).not.toHaveBeenCalled();
  const child = bootstrap('disabled', install.home, install.soffice()!);
  await helloFrom(child);
  const peer = await connectLocal(endpoint);
  expect((await readFrames(peer).next()).done).toBe(true);
  expect(await enabled(install)).toMatchObject(busy);
}, processTimeout);

test('post-ownership setup failure releases ownership before reporting failure', async () => {
  const spawn = observeLaunch();
  const { install, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  barrier = true;
  onHeld = (child) => { child.send('fail setup'); };
  expect(await enabled(install)).toMatchObject({
    ok: false, error: { kind: 'failed', message: 'Post-ownership setup failed' },
  });
  expect(opened.get(children[0])).toBe(1);
  barrier = false;
  await resultValue(await enabled(install)).close();
  expect(spawn).toHaveBeenCalledTimes(2);
  await reap(children[0]);
  expect(children[0].exitCode).toBe(1);
}, processTimeout);

test('raw service calls and forged peer roles retire only the sending socket', async () => {
  observeLaunch();
  const { install, endpoint, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const outside = resultValue(await enabled(install));
  const hello = { kind: 'hello', version: WIRE_VERSION, installId: outside.installId, epoch: null } as const;
  const frames = [
    { id: 'list', method: 'describe', payload: null },
    { id: 'watch', method: 'on', payload: { role: 'desktop' } },
    { id: 'raw write', method: 'call', payload: {
      role: 'desktop', service: 'repo', method: 'transaction',
      args: [{ writes: [{ kind: 'question', id: 'q_public', data: { text: 'Public write' }, expectedRev: null }] }],
    } },
  ];
  try {
    for (const request of frames) {
      const peer = await connectLocal(endpoint);
      const incoming = readFrames(peer);
      await writeFrame(peer, hello);
      expect((await incoming.next()).value).toMatchObject({ ...hello, epoch: outside.epoch });
      peer.write(`${JSON.stringify({ ...request, kind: 'request' })}\n`);
      expect((await incoming.next()).done).toBe(true);
    }
    for (const invalid of [{ ...hello, role: 'desktop' }, { ...hello, epoch: '' }]) {
      const peer = await connectLocal(endpoint);
      const incoming = readFrames(peer);
      peer.write(`${JSON.stringify(invalid)}\n`);
      expect((await incoming.next()).value).toMatchObject({ kind: 'hello' });
      expect((await incoming.next()).done).toBe(true);
    }
    const backend = composeBackend({
      sharedPath: shared, localPath, workPath: install.places().workPath, label: 'Fixture',
      user: () => 'Fixture', service: new StandInService(() => '', 'Fixture'),
    });
    try {
      await expect(backend.repo.get('question', 'q_public')).resolves.toEqual({ ok: true, value: null });
      await expect(outside.catalog.describe()).resolves.toMatchObject({ ok: true });
    } finally {
      await backend.close();
    }
  } finally {
    await outside.close();
  }
}, processTimeout);

test('dropped catalog requests settle as unreachable when the host dies', async () => {
  observeLaunch();
  const { install, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const accepted = new Promise<void>((resolve) => { requestHeld = resolve; });
  // A launcher detaches its bootstrap IPC after startup, so keep a direct fixture parent for this barrier.
  const child = bootstrap('enabled', install.home, install.soffice()!);
  child.on('message', (message) => { if (message === 'request held') requestHeld?.(); });
  await helloFrom(child);
  const outside = resultValue(await enabled(install));
  try {
    const waiting = outside.catalog.dispatch({ name: 'ListDeals', input: {} });
    await accepted;
    await reap(child, 'SIGKILL');
    expect(await waiting).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
  } finally {
    await outside.close();
  }
}, processTimeout);

test('an incompatible bootstrap stops the child it launched', async () => {
  const spawn = observeLaunch();
  const { install, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  badBootstrap = true;
  expect(await enabled(install)).toMatchObject(unavailable);
  expect(children[0].connected).toBe(false);
  await vi.waitFor(() => expect(children[0].signalCode ?? children[0].exitCode).not.toBeNull());
  badBootstrap = false;
  await resultValue(await enabled(install)).close();
  expect(spawn).toHaveBeenCalledTimes(2);
}, processTimeout);

test('outside starter handles a child error after bootstrap', async () => {
  observeLaunch();
  const { install, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const outside = resultValue(await enabled(install));
  try {
    expect(() => children[0].emit('error', new Error('Late child error'))).not.toThrow();
  } finally {
    await outside.close();
  }
}, processTimeout);

test('inherited IPC is bootstrap-only and explicit shutdown releases the reservation', async () => {
  const { install, endpoint, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const child = bootstrap('enabled', install.home, install.soffice()!);
  const hello = await helloFrom(child);
  const outside = resultValue(await enabled(install));
  expect(outside.epoch).toBe(hello.epoch);
  const replies: unknown[] = [];
  child.on('message', (response) => replies.push(response));
  const { installId, version } = hello;
  child.send({ kind: 'hello', installId, version, epoch: null });
  child.send({ kind: 'request', id: 'old-catalog', method: 'catalog.describe', payload: null });
  child.send({ kind: 'request', id: 'old-call', method: 'call', payload: { service: 'repo', method: 'close', args: [] } });
  const exited = reap(child);
  child.send('shutdown');
  await exited;
  expect(child.exitCode).toBe(0);
  expect(replies).toEqual([]);
  expect(await outside.catalog.describe()).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
  const replacement = await listenLocal(endpoint, (peer) => peer.destroy());
  await replacement.close();
}, processTimeout);
