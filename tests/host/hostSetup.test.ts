// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { StandInService } from '../../src/backend/service';
import { fail, invalid, ok, resultValue, unavailable } from '../../src/domain/result';
import { hostSetup } from '../../src/host/hostSetup';
import { resolveInstall } from '../../src/host/install';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import type { AiSignIn } from '../../src/ports';
import { deferred, processTimeout } from './hostLifecycleHarness';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const clean of cleanups.splice(0)) clean(); });

/** A fresh profile: no saved folder yet. */
function freshProfile() {
  const home = mkdtempSync(path.join(tmpdir(), 'punchlist-setup-'));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const install = resolveInstall({ appData: home, env: { PUNCHLIST_HOME: home } });
  const { localPath, workPath } = install.places();
  const backendOptions = (sharedPath: string) => ({
    sharedPath, localPath, workPath, label: 'Test host', user: () => 'Test user',
    service: new StandInService(() => '', 'Test user'),
  });
  return { home, install, backendOptions };
}

function teamFolder(home: string) {
  const folder = path.join(home, 'team');
  mkdirSync(folder);
  writeFileSync(path.join(folder, 'changes-fixture-_-0001.jsonl'), '');
  return folder;
}

const pasted: string[] = [];
const signin: AiSignIn = {
  status: async () => ok({ signedIn: pasted.length > 0, sso: false, apiKey: true }),
  signIn: async () => fail(invalid('no sso')),
  paste: async (key) => { pasted.push(key); return ok(undefined); },
};

async function setupHost() {
  const profile = freshProfile();
  const host = resultValue(await startHost({
    install: profile.install, backendOptions: profile.backendOptions, storeServices: hostServices, signin,
    allowNoFolder: true,
  }));
  cleanups.push(() => void host.close());
  return { ...profile, host, setup: hostSetup({ place: host.place, signin }) };
}

test('a host without allowNoFolder still refuses to start with no saved folder', async () => {
  const profile = freshProfile();
  const started = await startHost({
    install: profile.install, backendOptions: profile.backendOptions, storeServices: hostServices,
  });
  expect(started).toMatchObject({ ok: false });
}, processTimeout);

test('with allowNoFolder the host starts with no runtime and serves sign-in and the folder', async () => {
  const { host, setup } = await setupHost();
  expect(host.active()).toBeNull();
  const status = { method: 'catalog.dispatch', payload: { name: 'SignIn', input: { status: true } } } as const;
  expect(await setup(status)).toEqual(ok({
    kind: 'action', data: { signedIn: false, sso: false, apiKey: true },
  }));
  const folder = { method: 'catalog.dispatch', payload: { name: 'TeamFolder', input: {} } } as const;
  expect(await setup(folder)).toMatchObject({ ok: true, value: { kind: 'action', data: { path: null } } });
}, processTimeout);

test('any other entry says to set the folder first, and a confirmation is not found', async () => {
  const { setup } = await setupHost();
  const list = { method: 'catalog.dispatch', payload: { name: 'ListDeals', input: {} } } as const;
  const refused = await setup(list);
  expect(refused).toMatchObject({ ok: false, error: { message: expect.stringContaining('team --folder') } });
  const confirm = { method: 'catalog.confirm', payload: { receipt: 'r', answer: { kind: 'approve' } } } as const;
  expect(await setup(confirm)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
}, processTimeout);

test('setting the folder starts the runtime, and a bad folder is refused', async () => {
  const { host, home, setup } = await setupHost();
  const missing = path.join(home, 'nope');
  const bad = { method: 'catalog.dispatch', payload: { name: 'TeamFolder', input: { folder: missing } } };
  expect(await setup(bad as never)).toMatchObject({ ok: false });
  expect(host.active()).toBeNull();
  const use = { method: 'catalog.dispatch', payload: { name: 'TeamFolder', input: { folder: teamFolder(home) } } };
  expect(await setup(use as never)).toMatchObject({ ok: true });
  expect(host.active()).not.toBeNull();
}, processTimeout);

test('a pasted key reaches sign-in and never comes back in a reply', async () => {
  const { setup } = await setupHost();
  const key = 'sk-secret-key-123';
  const paste = { method: 'catalog.dispatch', payload: { name: 'SignIn', input: { key } } } as const;
  const reply = await setup(paste);
  expect(pasted).toContain(key);
  expect(JSON.stringify(reply)).not.toContain(key);
  vi.restoreAllMocks();
}, processTimeout);

test('the setup route is only for a fresh install, and ends once a folder is chosen', async () => {
  const { host, home, setup } = await setupHost();
  expect(host.inSetup()).toBe(true);
  const use = { method: 'catalog.dispatch', payload: { name: 'TeamFolder', input: { folder: teamFolder(home) } } };
  expect(await setup(use as never)).toMatchObject({ ok: true });
  expect(host.inSetup()).toBe(false);
}, processTimeout);

test('unreadable saved settings stop the start instead of looking like a fresh install', async () => {
  const profile = freshProfile();
  const { localPath } = profile.install.places();
  mkdirSync(localPath, { recursive: true });
  writeFileSync(path.join(localPath, 'settings.json'), '{');
  const started = await startHost({
    install: profile.install, backendOptions: profile.backendOptions, storeServices: hostServices, allowNoFolder: true,
  });
  expect(started).toMatchObject({ ok: false });
}, processTimeout);

test('the setup route checks a request like the catalog does', async () => {
  const { setup } = await setupHost();
  const withSubmission = { name: 'SignIn', input: { status: true }, submissionId: 's-1' };
  expect(await setup({ method: 'catalog.dispatch', payload: withSubmission })).toMatchObject({ ok: true });
  expect(await setup({ method: 'catalog.describe', payload: { extra: true } })).toMatchObject({ ok: false });
  const withBase = { name: 'SignIn', input: { status: true }, base: 1 };
  expect(await setup({ method: 'catalog.dispatch', payload: withBase })).toMatchObject({ ok: false });
  const withGrant = { name: 'SignIn', input: { status: true }, fileGrant: 'grant_1' };
  expect(await setup({ method: 'catalog.dispatch', payload: withGrant })).toMatchObject({ ok: false });
}, processTimeout);

test('a file staged while no folder is set is answered with how to set the folder', async () => {
  const { setup } = await setupHost();
  const payload = { name: 'SignIn', input: { status: true } };
  const withBytes = { method: 'catalog.dispatch', payload, bytes: new Uint8Array(1) } as const;
  const reply = await setup(withBytes);
  expect(reply).toMatchObject({ ok: false, error: { message: expect.stringContaining('punchlist team --folder') } });
}, processTimeout);

test('a sign-in during a folder choice does not release the choice', async () => {
  const release = deferred<void>();
  const place = {
    get: async () => ok({ path: null, found: [], suggested: '' }),
    use: async () => { await release.promise; return ok(undefined); },
  };
  const setup = hostSetup({ place, signin });
  const first = setup({ method: 'catalog.dispatch', payload: { name: 'TeamFolder', input: { folder: '/tmp/x' } } });
  await setup({ method: 'catalog.dispatch', payload: { name: 'SignIn', input: { status: true } } });
  expect(setup.busy()).toBe(true);
  release.resolve();
  await first;
}, processTimeout);

test('a second folder choice while one is being made is refused', async () => {
  const profile = freshProfile();
  const release = deferred<void>();
  const place = {
    get: async () => ok({ path: null, found: [], suggested: '' }),
    use: async () => { await release.promise; return ok(undefined); },
  };
  const setup = hostSetup({ place, signin });
  const payload = { name: 'TeamFolder', input: { folder: profile.home } };
  const request = { method: 'catalog.dispatch', payload } as const;
  const first = setup(request);
  expect(await setup(request)).toMatchObject({ ok: false, error: { kind: 'rejected' } });
  release.resolve();
  expect(await first).toMatchObject({ ok: true });
}, processTimeout);

test('a provider refusal that quotes the key does not reach the reply', async () => {
  const key = 'sk-canary-987';
  const leaky: AiSignIn = { ...signin, paste: async () => unavailable(`provider said ${key} is wrong`) };
  const place = { get: async () => ok({ path: null, found: [], suggested: '' }), use: async () => ok(undefined) };
  const setup = hostSetup({ place, signin: leaky });
  const reply = await setup({ method: 'catalog.dispatch', payload: { name: 'SignIn', input: { key } } });
  expect(JSON.stringify(reply)).not.toContain(key);
}, processTimeout);

test('while a folder is being chosen the route reports busy, so other requests stay on it', async () => {
  const release = deferred<void>();
  const place = {
    get: async () => ok({ path: null, found: [], suggested: '' }),
    use: async () => { await release.promise; return ok(undefined); },
  };
  const setup = hostSetup({ place, signin });
  expect(setup.busy()).toBe(false);
  const payload = { name: 'TeamFolder', input: { folder: '/tmp/x' } };
  const first = setup({ method: 'catalog.dispatch', payload });
  expect(setup.busy()).toBe(true);
  release.resolve();
  await first;
  expect(setup.busy()).toBe(false);
}, processTimeout);
