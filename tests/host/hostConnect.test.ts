import { pathToFileURL } from 'node:url';
// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { waitForStep } from '../deadlines';
import childProcess, { type ChildProcess } from 'node:child_process';
import { EventEmitter, on } from 'node:events';
import fs from 'node:fs/promises';
import { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { afterAll, beforeAll, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { composeBackend } from '../../src/backend/compose';
import { StandInService } from '../../src/backend/service';
import { checkControl, control, type Control } from '../../src/control';
import { saveSharedFolder } from '../../src/host/folderKeeper';
import { resolveInstall } from '../../src/host/install';
import { connectLocal, listenLocal } from '../../src/host/localSocket';
import { ownershipEndpoint } from '../../src/host/ownership';
import { MAX_FRAME_BYTES, readFrames, WIRE_VERSION, writeFrame } from '../../src/host/socketFrames';
import { whenSettled } from '../../src/domain/errors';
import { resultValue } from '../../src/domain/result';
import type { connectOrStart } from '../../src/host/connect';
import { buildHostFixture } from './buildHostFixture';
import { hostConnectFixturePlugin, ownConnectorStops } from './hostConnectBuildFixture';
import { rawPublicHello, waitForQuietPublicPeerToClose } from './publicHelloFixture';
import { processTimeout } from './hostLifecycleHarness';
import { noted } from '../../src/ports/errorNotes';
import { forwardOwnedFork, reapAtTestEnd, startChild } from '../processChild';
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
const observed = new Map<ChildProcess, ReturnType<typeof reapAtTestEnd>>();
const opened = new Map<ChildProcess, number>();
const unavailable = { ok: false, error: { kind: 'rejected', reason: 'unavailable' } };
const busy = { ok: false, error: { kind: 'rejected', reason: 'busy' } };
let output: string;
let enabled: typeof connectOrStart;
let disabled: typeof connectOrStart;
let barrier = false;
let onHeld: ((child: ChildProcess) => void) | undefined;
let beforeOwnership: ((child: ChildProcess) => void) | undefined;
let badBootstrap = false;
async function buildPair(name: string, outside: boolean) {
  const outDir = path.join(output, name);
  await buildHostFixture(outDir, [hostConnectFixturePlugin(outside)]);
  return (await import(/* @vite-ignore */ pathToFileURL(path.join(outDir, 'connect.mjs')).href)).connectOrStart;
}
beforeAll(async () => {
  await fs.mkdir('out', { recursive: true });
  output = await fs.mkdtemp(path.resolve('out/host-connect-'));
  enabled = await buildPair('enabled', true);
  disabled = await buildPair('disabled', false);
}, processTimeout);

afterAll(async () => {
  if (output) await fs.rm(output, { recursive: true, force: true });
});

beforeEach(() => onTestFinished(async () => {
  vi.restoreAllMocks();
  barrier = false;
  onHeld = undefined;
  beforeOwnership = undefined;
  badBootstrap = false;
  children.length = 0;
  observed.clear();
  opened.clear();
  if (process.platform !== 'win32') {
    for (const endpoint of endpoints) await fs.rm(path.dirname(endpoint), { recursive: true, force: true });
  }
  endpoints.length = 0;
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
}));

function observeLaunch() {
  ownConnectorStops((pid) => children.find((child) => child.pid === pid));
  return vi.spyOn(childProcess, 'fork').mockImplementation((file, args, options) => {
    const child = forwardOwnedFork(file, args ?? [], {
      ...options,
      env: {
        ...process.env,
        ...(barrier ? { PUNCHLIST_TEST_BARRIER: '1' } : {}),
        ...(beforeOwnership ? { PUNCHLIST_TEST_RACE: '1' } : {}),
        ...(badBootstrap ? { PUNCHLIST_TEST_BAD_BOOTSTRAP: '1' } : {}),
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    }, (handle) => {
      // This spy owns the fork handle, not handles inherited by detached host work.
      observed.set(handle, reapAtTestEnd(handle, 'the observed host launch', 'exit'));
    }, false);
    children.push(child);
    child.stderr?.on('data', (chunk) => process.stderr.write(chunk));
    child.on('message', (message) => {
      if (message === 'before ownership') beforeOwnership?.(child);
      if (message === 'held') onHeld?.(child);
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

test('closes a quiet hello then attaches without reading prerequisites or changing epoch', async () => {
  const spawn = observeLaunch();
  const { install, endpoint, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const first = resultValue(await enabled(install));
  const keyFile = path.join(install.home, 'public-host-key');
  const firstRecord = await fs.readFile(keyFile);
  await waitForQuietPublicPeerToClose(endpoint);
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
  await observed.get(children[0])!.stop('hard');
  const replacement = resultValue(await enabled(install));
  expect(replacement.installId).toBe(first.installId);
  expect(replacement.epoch).not.toBe(first.epoch);
  expect(firstRecord.equals(await fs.readFile(keyFile))).toBe(false);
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
    error: { message: 'Install LibreOffice.' },
  });
  expect(spawn).not.toHaveBeenCalled();
  expect(opened.size).toBe(0);
  expect(install.places().sharedPath).toBe(shared);
}, processTimeout);

test.each([
  ['version', 'Incompatible socket wire version'],
  ['install ID', 'Incompatible install identity'],
])('incompatible live peer blocks another start and the refusal says why (%s)', async (field, reason) => {
  const spawn = observeLaunch();
  const { install, endpoint } = await fixture();
  const listener = await listenLocal(endpoint, (peer) => {
    peer.resume();
    const hello = {
      kind: 'publicHostHello',
      version: field === 'version' ? WIRE_VERSION + 1 : WIRE_VERSION,
      installId: field === 'install ID' ? 'wrong' : endpoint.match(/[a-f0-9]{64}/)![0],
      epoch: 'epoch',
      build: 'unbuilt',
      proof: 'ab'.repeat(32),
    } as const;
    void writeFrame(peer, hello).catch((error) => { noted(error, 'a frame to a peer'); peer.destroy(); });
  });
  try {
    const refused = await enabled(install);
    expect(refused).toMatchObject(unavailable);
    expect(JSON.stringify(refused)).toContain(reason);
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
  const child = await waitForStep(held, 'the starter to reach its launch barrier');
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

test.each(['EOF', 'silence'])('%s before hello reports busy without starting a host', async (ending) => {
  const spawn = observeLaunch();
  const { install, endpoint, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  let accepted: Duplex | undefined;
  const listener = await listenLocal(endpoint, (peer) => {
    accepted = peer;
    peer.resume();
    if (ending === 'EOF') peer.end();
  });
  try {
    expect(await enabled(install)).toMatchObject(busy);
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    accepted?.destroy();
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
  const finished = Promise.race(attempts);
  const finishedEarly = finished.then((result) => {
    throw new Error('A launch finished before the contenders were released', {
      cause: result.ok ? undefined : result.error,
    });
  });
  await waitForStep(Promise.race([ready, finishedEarly]), 'both starters to reach ownership', 25_000);
  const [owner, contender] = contenders;
  owner.send('release');
  // On Linux the abstract reservation precedes the public listener. A loser probing in that gap can launch again.
  // The child released first cannot lose, because the other is parked at `before ownership` until it is released.
  expect(await waitForStep(Promise.race([held, finishedEarly]), 'the released starter to pause', 25_000)).toBe(owner);
  contender.send('release');
  expect(await finished).toMatchObject(busy);
  expect(opened.size).toBe(0);
  owner.send('release');
  const results = await Promise.all(attempts);
  const connections = results.flatMap((result) => result.ok ? [result.value] : []);
  expect(connections).toHaveLength(1);
  expect(spawn).toHaveBeenCalledTimes(2);
  expect([...opened.values()]).toEqual([1]);
  for (const connection of connections) await connection.close();
}, processTimeout);

function refuseSocketConnection(this: Socket) {
  queueMicrotask(() => this.destroy(Object.assign(new Error('No host endpoint'), { code: 'ENOENT' })));
  return this;
}

test('an endpoint still occupied at the launch deadline reports the last launch cause', async () => {
  const { install, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  vi.spyOn(Socket.prototype, 'connect').mockImplementation(refuseSocketConnection);
  let attempts = 0;
  vi.spyOn(childProcess, 'fork').mockImplementation(() => {
    // Stand in for a child that cannot bind an endpoint that still refuses connections.
    const child = Object.assign(new EventEmitter(), { connected: false, unref() {} });
    const message = `Bind refused on launch attempt ${++attempts}`;
    queueMicrotask(() => child.emit('message', { kind: 'startupFailed', code: 'EADDRINUSE', message }));
    return child as ChildProcess;
  });
  const result = await enabled(install);
  expect(attempts, JSON.stringify(result)).toBeGreaterThan(1);
  expect(result).toMatchObject({
    ok: false,
    error: {
      kind: 'rejected', reason: 'busy', message: expect.stringContaining(`Bind refused on launch attempt ${attempts})`),
    },
  });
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

test('a host disconnect during startup renders the bootstrap error once', async () => {
  observeLaunch();
  const { install, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  // This test starts at an absent endpoint and exercises the real child bootstrap, not Unix socket permissions.
  vi.spyOn(Socket.prototype, 'connect').mockImplementationOnce(refuseSocketConnection);
  beforeOwnership = (child) => { child.disconnect(); };
  const result = await enabled(install);
  if (result.ok) throw new Error('Expected a startup failure');
  expect(result.error.message.match(/Host disconnected during startup/g)).toHaveLength(1);
  expect(result.error.message).toContain("The host's log files are in");
}, processTimeout);

function bootstrap(name: 'enabled' | 'disabled', home: string, soffice: string, env = process.env) {
  const events = new EventEmitter();
  const child = startChild({
    name: 'the directly bootstrapped host', kind: 'fork', file: path.join(output, name, 'host.mjs'),
    args: [home, soffice], options: { execArgv: [], env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
    onMessage: (message) => events.emit('message', message),
  });
  void whenSettled(child.result).then(() => events.emit('exit'));
  onTestFinished(() => child.stop('hard'));
  return { child, events };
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

test('local record publication failure releases ownership before reporting failed startup', async () => {
  const spawn = observeLaunch();
  const { install, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const record = path.join(install.home, 'public-host-key');
  await fs.mkdir(record);
  expect(await enabled(install)).toMatchObject({ ok: false, error: { kind: 'failed' } });
  await fs.rmdir(record);
  await resultValue(await enabled(install)).close();
  expect(spawn).toHaveBeenCalledTimes(2);
}, processTimeout);

test('outside access off refuses launch and denies live socket peers without releasing ownership', async () => {
  const spawn = observeLaunch();
  const { install, endpoint, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  expect(await disabled(install)).toMatchObject(unavailable);
  expect(spawn).not.toHaveBeenCalled();
  const { events } = bootstrap('disabled', install.home, install.soffice()!);
  await helloFrom(events);
  await expect(fs.stat(path.join(install.home, 'public-host-key'))).rejects.toMatchObject({ code: 'ENOENT' });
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
    ok: false, error: { kind: 'failed', message: expect.stringContaining('Post-ownership setup failed') },
  });
  expect(opened.get(children[0])).toBe(1);
  barrier = false;
  await resultValue(await enabled(install)).close();
  expect(spawn).toHaveBeenCalledTimes(2);
  await observed.get(children[0])!.result;
  expect(children[0].exitCode).toBe(1);
}, processTimeout);

test('raw service calls and forged peer roles retire only the sending socket', async () => {
  observeLaunch();
  const { install, endpoint, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const outside = resultValue(await enabled(install));
  const hello = {
    kind: 'publicClientHello', version: WIRE_VERSION, installId: outside.installId, challenge: 'ab'.repeat(32),
  };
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
      await expect(rawPublicHello(peer, incoming, install)).resolves.toMatchObject({ epoch: outside.epoch });
      peer.write(`${JSON.stringify({ ...request, kind: 'request' })}\n`);
      expect((await incoming.next()).done).toBe(true);
    }
    for (const invalid of [{ ...hello, role: 'desktop' }, { ...hello, epoch: '' }]) {
      const peer = await connectLocal(endpoint);
      const incoming = readFrames(peer);
      peer.write(`${JSON.stringify(invalid)}\n`);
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

test('an oversized request closes only its public peer', async () => {
  observeLaunch();
  const { install, endpoint, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const outside = resultValue(await enabled(install));
  const peer = await connectLocal(endpoint);
  try {
    const frames = readFrames(peer);
    await expect(rawPublicHello(peer, frames, install)).resolves.toMatchObject({ epoch: outside.epoch });
    const closed = frames.next();
    peer.write(Buffer.alloc(MAX_FRAME_BYTES + 1, 0x20));
    expect((await closed).done).toBe(true);
    await expect(outside.catalog.describe()).resolves.toMatchObject({ ok: true });
  } finally {
    peer.destroy();
    await outside.close();
  }
}, processTimeout);

test('dropped catalog requests settle as unreachable when the host dies', async () => {
  const { install, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  // A launcher detaches its bootstrap IPC after startup, so keep a direct fixture parent for this barrier.
  const { child, events } = bootstrap('enabled', install.home, install.soffice()!, {
    ...process.env, PUNCHLIST_TEST_DROP: '1',
  });
  const accepted = new Promise<void>((resolve) => {
    events.on('message', (message) => { if (message === 'request held') resolve(); });
  });
  await helloFrom(events);
  const outside = resultValue(await enabled(install));
  try {
    const waiting = outside.catalog.dispatch({ name: 'ListDeals', input: {} });
    await waitForStep(accepted, 'the child to hold the catalog request');
    await child.stop('hard');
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
  await observed.get(children[0])!.result;
  expect(children[0].signalCode ?? children[0].exitCode).not.toBeNull();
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
  const { child, events } = bootstrap('enabled', install.home, install.soffice()!);
  const hello = await helloFrom(events);
  const outside = resultValue(await enabled(install));
  expect(outside.epoch).toBe(hello.epoch);
  const replies: unknown[] = [];
  events.on('message', (response) => replies.push(response));
  const { installId, version } = hello;
  child.send({ kind: 'hello', installId, version, epoch: null });
  child.send({ kind: 'request', id: 'old-catalog', method: 'catalog.describe', payload: null });
  child.send({ kind: 'request', id: 'old-call', method: 'call', payload: { service: 'repo', method: 'close', args: [] } });
  child.send('shutdown');
  await child.result;
  expect(child.exitCode).toBe(0);
  expect(replies).toEqual([]);
  expect(await outside.catalog.describe()).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
  const replacement = await listenLocal(endpoint, (peer) => peer.destroy());
  await replacement.close();
}, processTimeout);
vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;
