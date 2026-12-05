// @vitest-environment node
import childProcess, { type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { build, type Plugin } from 'vite';
import { composeBackend } from '../../src/backend/compose';
import { StandInService } from '../../src/backend/service';
import { checkControl, control, type Control } from '../../src/control';
import { saveSharedFolder } from '../../src/desktop/host';
import type { connectOrStart } from '../../src/host/connect';
import { resolveInstall } from '../../src/host/install';
import { connectLocal, listenLocal } from '../../src/host/localSocket';
import { ownershipEndpoint } from '../../src/host/ownership';
import { readFrames, WIRE_VERSION, writeFrame } from '../../src/host/socketFrames';
import { resultValue } from '../../src/domain/result';
import { normalizeFixtureSource } from './fixtureSource';

// @ts-expect-error The builder is a standalone JavaScript script.
import { buildHost } from '../../scripts/host-build.mjs';
import { processTimeout } from './hostLifecycleHarness';

test('checks outside access as a rebuild-time Boolean', () => {
  expect(control.desktop.outsideAccess).toBe(false);
  for (const outsideAccess of [false, true]) {
    expect(checkControl({ ...control, desktop: { ...control.desktop, outsideAccess } })).toEqual([]);
  }
  for (const outsideAccess of [undefined, 'true']) {
    const values = { ...control, desktop: { ...control.desktop, outsideAccess } } as unknown as Control;
    expect(checkControl(values)).toEqual([expect.stringMatching(/^desktop\.outsideAccess /)]);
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
        expect(source.match(/hostHello: time\(5 \* SECOND/g)).toHaveLength(1);
        return source.replace('outsideAccess = flag(false', 'outsideAccess = flag(true')
          .replace('hostHello: time(5 * SECOND', 'hostHello: time(1 * SECOND');
      }
      if (id.endsWith('/src/host/main.ts')) {
        source = normalizeFixtureSource(source);
        const anchors = [
          'const { value: host, owner }', 'await startOwned(install, async () => {',
          'if (control.desktop.outsideAccess) accept =', 'const reply =', 'process.send(local,',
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
        `).replace('if (control.desktop.outsideAccess) accept =', `
          process.send('opened');
          if (failSetup) throw new Error('Post-ownership setup failed');
          if (control.desktop.outsideAccess) accept =
        `)
          .replace('const reply =', `
            if (process.env.PUNCHLIST_TEST_DROP && request.data.payload?.args?.includes('q_pending')) {
              process.send('request held');
              return;
            }
            const reply =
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
  const resources = path.join(root, 'resources');
  const program = path.join(resources, 'libreoffice', 'program');
  await fs.mkdir(program, { recursive: true });
  await fs.writeFile(path.join(program, process.platform === 'win32' ? 'soffice.exe' : 'soffice'), '');
  const shared = path.join(root, 'shared');
  await fs.mkdir(shared);
  const install = resolveInstall({ appData: root, env: {}, resources });
  const endpoint = await ownershipEndpoint(install);
  endpoints.push(endpoint);
  const { localPath } = install.places();
  return { install, endpoint, shared, localPath };
}

async function waitForQuietPeerToClose(endpoint: string) {
  const peer = await connectLocal(endpoint);
  try {
    const closed = once(peer, 'close', { signal: AbortSignal.timeout(5_000) });
    peer.resume();
    await closed;
  } finally {
    peer.destroy();
  }
}

test('closes a quiet hello then attaches without reading prerequisites or changing epoch', async () => {
  const spawn = observeLaunch();
  const { install, endpoint, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const first = resultValue(await enabled(install, 'outside'));
  await waitForQuietPeerToClose(endpoint);
  const probe = vi.fn(() => { throw new Error('preflight ran'); });
  const attach = () => enabled({ ...install, places: probe, soffice: probe }, 'outside');
  const second = resultValue(await attach());
  expect(second).toMatchObject({ installId: first.installId, epoch: first.epoch });
  expect(probe).not.toHaveBeenCalled();
  expect(spawn).toHaveBeenCalledTimes(1);
  expect([...opened.values()]).toEqual([1]);
  expect(await enabled(install, 'desktop')).toMatchObject(unavailable);
  expect(await disabled(install, 'outside')).toMatchObject(unavailable);
  await first.close();
  await second.close();
  const third = resultValue(await attach());
  expect(third.epoch).toBe(first.epoch);
  await third.close();
  await reap(children[0], 'SIGKILL');
  const replacement = resultValue(await enabled(install, 'outside'));
  expect(replacement.installId).toBe(first.installId);
  expect(replacement.epoch).not.toBe(first.epoch);
  await replacement.close();
}, processTimeout);

test('missing settings, Punchlist folder or Office refuses before backend open', async () => {
  const spawn = observeLaunch();
  const { install, shared, localPath } = await fixture();
  const settings = path.join(localPath, 'settings.json');
  const suggested = { ...install, places: () => ({ ...install.places(), suggested: shared }) };
  // #1739: Only the outside client may start a host with no saved folder (setup mode, see launchArgs).
  expect(await enabled(suggested, 'desktop')).toMatchObject(unavailable);
  expect(await disabled(install, 'outside')).toMatchObject(unavailable);
  expect(await enabled(install, 'desktop')).toMatchObject(unavailable);
  await fs.mkdir(localPath, { recursive: true });
  await fs.writeFile(settings, '{');
  expect(await enabled(install, 'desktop')).toMatchObject(unavailable);
  expect(await fs.readFile(settings, 'utf8')).toBe('{');
  await fs.unlink(settings);
  const absent = path.join(shared, 'absent');
  saveSharedFolder(localPath, absent);
  expect(await enabled(install, 'outside')).toMatchObject(unavailable);
  await fs.writeFile(absent, '');
  expect(await enabled(install, 'outside')).toMatchObject(unavailable);
  saveSharedFolder(localPath, shared);
  expect(await enabled({ ...install, soffice: () => null }, 'outside')).toMatchObject(unavailable);
  expect(spawn).not.toHaveBeenCalled();
  expect(opened.size).toBe(0);
  expect(install.places().sharedPath).toBe(shared);
  await resultValue(await enabled(install, 'outside')).close();
  expect(spawn).toHaveBeenCalledOnce();
  expect(spawn.mock.calls[0][1]).toEqual([install.home, install.soffice()]);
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
    for (const connect of [enabled, disabled]) expect(await connect(install, 'desktop')).toMatchObject(unavailable);
    expect(await enabled(install, 'outside')).toMatchObject(unavailable);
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
  const starting = enabled(install, 'outside');
  const child = await held;
  try {
    for (const connect of [enabled, disabled]) expect(await connect(install, 'desktop')).toMatchObject(busy);
    expect(await enabled(install, 'outside')).toMatchObject(busy);
    expect(await disabled(install, 'outside')).toMatchObject(unavailable);
  } finally {
    child.send('release');
  }
  const first = resultValue(await starting);
  const second = resultValue(await enabled(install, 'outside'));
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
    expect(await enabled(install, 'outside')).toMatchObject(busy);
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
  const attempts = [enabled(install, 'outside'), enabled(install, 'outside')];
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
  expect(await enabled(install, 'outside')).toMatchObject({ ok: false, error: { kind: 'failed' } });
  await fs.rmdir(blocked);
  await resultValue(await enabled(install, 'outside')).close();
}, processTimeout);

test('outside access off blocks attach and start without blocking desktop', async () => {
  const spawn = observeLaunch();
  const { install, endpoint, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  expect(await disabled(install, 'outside')).toMatchObject(unavailable);
  expect(spawn).not.toHaveBeenCalled();
  const desktop = resultValue(await disabled(install, 'desktop'));
  expect(resultValue(await desktop.describe()).repo).toContain('list');
  expect(await desktop.call('repo', 'list', ['deal'])).toEqual({ ok: true, value: [] });
  const peer = await connectLocal(endpoint);
  expect((await readFrames(peer).next()).done).toBe(true);
  expect(await disabled(install, 'desktop')).toMatchObject(busy);
  expect(await enabled(install, 'outside')).toMatchObject(busy);
  await desktop.close();
  expect(await disabled(install, 'desktop')).toMatchObject(busy);
}, processTimeout);

test('post-ownership setup failure releases ownership before reporting failure', async () => {
  const spawn = observeLaunch();
  const { install, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  barrier = true;
  onHeld = (child) => { child.send('fail setup'); };
  expect(await enabled(install, 'desktop')).toMatchObject({
    ok: false, error: { kind: 'failed', message: 'Post-ownership setup failed' },
  });
  expect(opened.get(children[0])).toBe(1);
  barrier = false;
  await resultValue(await enabled(install, 'desktop')).close();
  expect(spawn).toHaveBeenCalledTimes(2);
  await reap(children[0]);
  expect(children[0].exitCode).toBe(1);
}, processTimeout);

test('public peers cannot describe or call private services even with outside access on', async () => {
  observeLaunch();
  const { install, endpoint, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const desktop = resultValue(await enabled(install, 'desktop'));
  const outside = resultValue(await enabled(install, 'outside'));
  expect(await outside.describe()).toMatchObject(unavailable);
  expect(await outside.call('repo', 'transaction', [{ writes: [] }])).toMatchObject(unavailable);
  expect(await outside.call('repo', 'list', ['deal', undefined])).toMatchObject(unavailable);

  const peer = await connectLocal(endpoint);
  const frames = readFrames(peer);
  const hello = { kind: 'hello', version: WIRE_VERSION, installId: outside.installId, epoch: null } as const;
  await writeFrame(peer, hello);
  expect((await frames.next()).value).toMatchObject({ ...hello, epoch: outside.epoch });
  await writeFrame(peer, { kind: 'request', id: 'watch', method: 'on', payload: { role: 'desktop' } });
  expect((await frames.next()).value).toMatchObject({ kind: 'response', id: 'watch', payload: unavailable });
  await writeFrame(peer, {
    kind: 'request', id: 'write', method: 'call',
    payload: {
      role: 'desktop', service: 'repo', method: 'transaction',
      args: [{ writes: [{ kind: 'question', id: 'q_public', data: { text: 'Public write' }, expectedRev: null }] }],
    },
  });
  expect((await frames.next()).value).toMatchObject({ kind: 'response', id: 'write', payload: unavailable });
  peer.destroy();

  for (const invalid of [{ ...hello, role: 'desktop' }, { ...hello, epoch: '' }]) {
    const rogue = await connectLocal(endpoint);
    const incoming = readFrames(rogue);
    rogue.write(`${JSON.stringify(invalid)}\n`);
    expect((await incoming.next()).value).toMatchObject({ kind: 'hello' });
    expect((await incoming.next()).done).toBe(true);
  }
  expect(await desktop.call('repo', 'get', ['question', 'q_public'])).toEqual({ ok: true, value: null });
  await outside.close();
  await desktop.close();
}, processTimeout);

test('private allowlist and dropped requests settle at the bridge', async () => {
  observeLaunch();
  const { install, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const accepted = new Promise<void>((resolve) => { requestHeld = resolve; });
  const desktop = resultValue(await disabled(install, 'desktop'));
  expect(await desktop.call('repo', 'close', [])).toMatchObject({ ok: false, error: { kind: 'failed' } });
  const [description, deals] = await Promise.all([desktop.describe(), desktop.call('repo', 'list', ['deal'])]);
  expect(resultValue(description).repo).toContain('list');
  expect(deals).toEqual({ ok: true, value: [] });
  const send = vi.spyOn(children[0], 'send');
  const waiting = desktop.call('repo', 'get', ['question', 'q_pending']);
  await accepted;
  await reap(children[0], 'SIGKILL');
  expect(await waiting).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
  expect(send).toHaveBeenCalledTimes(1);
}, processTimeout);

test('incompatible desktop bootstrap refuses and detaches', async () => {
  const spawn = observeLaunch();
  const { install, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  badBootstrap = true;
  expect(await disabled(install, 'desktop')).toMatchObject(unavailable);
  expect(children[0].connected).toBe(false);
  await vi.waitFor(() => expect(children[0].signalCode ?? children[0].exitCode).not.toBeNull());
  badBootstrap = false;
  await resultValue(await disabled(install, 'desktop')).close();
  expect(spawn).toHaveBeenCalledTimes(2);
}, processTimeout);

test('outside starter handles a child error after bootstrap', async () => {
  observeLaunch();
  const { install, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const outside = resultValue(await enabled(install, 'outside'));
  try {
    expect(() => children[0].emit('error', new Error('Late child error'))).not.toThrow();
  } finally {
    await outside.close();
  }
}, processTimeout);

test('explicit test shutdown releases the reservation', async () => {
  observeLaunch();
  const { install, endpoint, shared, localPath } = await fixture();
  saveSharedFolder(localPath, shared);
  const desktop = resultValue(await enabled(install, 'desktop'));
  const publicPeer = await connectLocal(endpoint);
  const publicFrames = readFrames(publicPeer);
  expect((await publicFrames.next()).value).toMatchObject({ kind: 'hello', epoch: desktop.epoch });
  const closed = publicFrames.next();
  const child = children[0];
  const exited = reap(child);
  child.send('shutdown');
  expect((await closed).done).toBe(true);
  await exited;
  expect(child.exitCode).toBe(0);
  expect(await desktop.describe()).toMatchObject({ ok: false, error: { kind: 'unreachable' } });
  await resultValue(await disabled(install, 'desktop')).close();
}, processTimeout);
