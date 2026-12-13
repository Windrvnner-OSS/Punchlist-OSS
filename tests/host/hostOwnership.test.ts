// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { startChildChannel } from '../childMessage';
import type { startChild } from '../processChild';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { unusable } from '../../src/backend/teamFolderFiles';
import { SHARED_FOLDER } from '../../src/host/platform';
import { saveSharedFolder } from '../../src/host/folderKeeper';
import { resolveInstall } from '../../src/host/install';
import * as localSocket from '../../src/host/localSocket';
import { installIdentity, ownershipAddress, ownershipEndpoint, startOwned } from '../../src/host/ownership';

// @ts-expect-error The fixture builder is a standalone JavaScript script.
import { buildSocketFixture } from '../../scripts/socket-test-build.mjs';
import { processTimeout } from './hostLifecycleHarness';

let buildDir: string;
const children: ReturnType<typeof startChild>[] = [];
const endpoints = new Set<string>();
const linuxEndpointPattern = /^\/tmp\/punchlist-[a-f0-9]{64}\/host\.sock$/;
const profiles: string[] = [];

function temporaryProfile() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-test-'));
  profiles.push(root);
  return root;
}

beforeAll(async () => {
  buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pl-ownership-build-'));
  await buildSocketFixture(buildDir);
}, processTimeout);

afterAll(() => fs.rmSync(buildDir, { recursive: true, force: true }), processTimeout);

async function exit(child: ReturnType<typeof startChild>, kill = false) {
  if (kill) await child.stop('hard');
  else await child.result;
}

afterEach(async () => {
  await Promise.all(children.splice(0).map((child) => exit(child, true)));
  if (process.platform === 'linux') {
    for (const endpoint of endpoints) {
      if (linuxEndpointPattern.test(endpoint)) {
        fs.rmSync(path.dirname(endpoint), { recursive: true, force: true });
      }
    }
  }
  endpoints.clear();
  for (const root of profiles.splice(0)) fs.rmSync(root, { recursive: true, force: true });
}, processTimeout);

it('resolves the platform install home without reading settings', () => {
  const root = temporaryProfile();
  const exists = vi.fn(() => false);
  const read = vi.spyOn(fs, 'readFileSync');
  const appData = 'C:\\Roaming Profile';
  const local = 'C:\\Local Profile';
  try {
    const cases = [
      [{ PUNCHLIST_HOME: 'custom home', LOCALAPPDATA: local }, 'custom home'],
      [{ PUNCHLIST_HOME: '', LOCALAPPDATA: local }, path.win32.join(local, 'Punchlist')],
      [{ LOCALAPPDATA: '' }, path.win32.join(appData, 'Punchlist')],
    ] as const;
    for (const [env, expected] of cases) {
      const install = resolveInstall({ appData, env, platform: 'win32', exists });
      expect(install.home).toBe(expected);
      expect(install.preferencesPath).toBe(path.win32.join(expected, 'preferences'));
    }
    expect(resolveInstall({ appData: root, env: {}, platform: 'linux', exists }).home)
      .toBe(path.posix.join(root, 'Punchlist'));
    expect(read).not.toHaveBeenCalled();
    expect(exists).not.toHaveBeenCalled();
    expect(fs.readdirSync(root)).toEqual([]);
  } finally {
    read.mockRestore();
  }
}, processTimeout);

it.each([
  ['win32', /^\\\\\.\\pipe\\punchlist-[0-9a-f]{64}$/],
  ['linux', linuxEndpointPattern],
] as const)('uses the install platform for the ownership endpoint (%s)', async (platform, expected) => {
  const root = temporaryProfile();
  const home = path.join(root, 'Punchlist');
  const install = resolveInstall({ appData: root, env: { PUNCHLIST_HOME: home }, platform });
  expect(await ownershipEndpoint(install)).toMatch(expected);
}, processTimeout);

it('derives the install identity and the ownership endpoint together (#2275)', async () => {
  const root = temporaryProfile();
  const install = resolveInstall({
    appData: root, env: { PUNCHLIST_HOME: path.join(root, 'Punchlist') }, platform: 'linux',
  });
  const address = await ownershipAddress(install);
  expect(address).toEqual({
    installId: await installIdentity(install), endpoint: await ownershipEndpoint(install),
  });
}, processTimeout);

it('reuses saved places and discovers installed Office', () => {
  const root = temporaryProfile();
  const localPath = path.join(root, 'local');
  const sharedPath = path.join(root, 'Shared folder');
  const workDrive = path.join(root, 'Work OneDrive');
  const personalDrive = path.join(root, 'Personal OneDrive');
  const installed = 'C:\\Program Files\\LibreOffice\\program\\soffice.exe';
  const available = new Set([installed, workDrive, personalDrive]);
  const env = { PUNCHLIST_HOME: root, OneDriveCommercial: workDrive, OneDrive: personalDrive };
  const install = resolveInstall({
    appData: root, env, platform: 'win32', exists: (name) => available.has(name),
  });
  saveSharedFolder(localPath, sharedPath);
  expect(install.places()).toEqual({
    localPath, sharedPath, workPath: path.join(root, 'work'),
    libreOfficeProfile: path.join(root, 'libreoffice'), suggested: path.join(workDrive, SHARED_FOLDER),
  });
  available.delete(workDrive);
  expect(install.places().suggested).toBe(path.join(personalDrive, SHARED_FOLDER));
  expect(install.soffice()).toBe(installed);
  available.clear();
  expect(install.soffice()).toBeNull();
}, processTimeout);

async function starter(profile: string, style: 'profile' | 'explicit', barrier = 'before acquire', home?: string) {
  const env = style === 'profile'
    ? { LOCALAPPDATA: profile }
    : { PUNCHLIST_HOME: home ?? path.join(profile, 'Punchlist') };
  const args = { appData: profile, env };
  const cwd = style === 'profile' ? profile : buildDir;
  const { child, receive } = startChildChannel({
    name: 'the ownership fixture', kind: 'fork', file: path.join(buildDir, 'localSocketProcess.mjs'),
    stopTarget: 'handle',
    args: ['owned', JSON.stringify(args), barrier], options: { cwd, execArgv: [], silent: true },
  }, 'Ownership fixture exited');
  children.push(child);
  const endpoint = await receive() as string;
  endpoints.add(endpoint);
  return {
    child, endpoint,
    send(command = 'go') {
      const next = receive();
      child.send(command);
      return next;
    },
  };
}

async function closeStarter(owner: Awaited<ReturnType<typeof starter>>) {
  expect(await owner.send()).toBe('started');
  expect(await owner.send()).toBe('closed');
  await exit(owner.child);
}

it.each(['profile', 'explicit', 'together', ...(process.platform === 'linux' ? ['abstract'] : [])] as const)(
  'racing starters acquire ownership once (%s)', async (order) => {
    const profile = temporaryProfile();
    const first = await starter(profile, order === 'explicit' ? 'explicit' : 'profile',
      order === 'abstract' ? 'ownership' : undefined);
    const second = await starter(profile, order === 'explicit' ? 'profile' : 'explicit');
    expect(first.endpoint).toBe(second.endpoint);
    let owner = first;
    if (order === 'together') {
      const outcomes = await Promise.all([first.send(), second.send()]);
      owner = outcomes[0] === 'startup entered' ? first : second;
      expect(outcomes.sort()).toEqual(['EADDRINUSE', 'startup entered']);
    } else {
      expect(await first.send()).toBe(order === 'abstract' ? 'ownership held' : 'startup entered');
      expect(await second.send()).toBe('EADDRINUSE');
      if (order === 'abstract') expect(await first.send()).toBe('startup entered');
    }
    await closeStarter(owner);
    const next = await starter(profile, 'explicit');
    expect(await next.send()).toBe('startup entered');
    await exit(next.child, true);
    const recovered = await starter(profile, 'profile');
    expect(await recovered.send()).toBe('startup entered');
    await closeStarter(recovered);
  }, processTimeout,
);

it('failed startup releases ownership', async () => {
  const profile = temporaryProfile();
  const failed = await starter(profile, 'profile');
  expect(await failed.send()).toBe('startup entered');
  expect(await failed.send('fail')).toBe('InjectedStartupError: repository open failed');
  expect(failed.child.connected).toBe(true);
  expect(failed.child.exitCode).toBeNull();

  const owner = await starter(profile, 'explicit');
  expect(owner.endpoint).toBe(failed.endpoint);
  expect(await owner.send()).toBe('startup entered');
  const rival = await starter(profile, 'profile');
  expect(await rival.send()).toBe('EADDRINUSE');
  await closeStarter(owner);
  expect(await failed.send()).toBe('exiting failed starter');
  await exit(failed.child);
}, processTimeout);

it('ownership follows the canonical home rather than the shared folder', async () => {
  const profile = temporaryProfile();
  const separate = temporaryProfile();
  const home = process.platform === 'linux'
    ? path.join(profile, 'a long directory'.repeat(6), 'another long directory'.repeat(6))
    : path.join(profile, 'Punchlist');
  const alias = process.platform === 'linux' ? path.join(profile, 'install alias') : home.toUpperCase();
  const shared = path.join(profile, 'Shared folder');
  for (const installHome of [home, path.join(separate, 'Punchlist')]) {
    saveSharedFolder(path.join(installHome, 'local'), shared);
  }
  if (process.platform === 'linux') fs.symlinkSync(home, alias, 'dir');
  const owner = await starter(profile, 'explicit', undefined, home);
  if (process.platform === 'linux') {
    expect(owner.endpoint).toMatch(linuxEndpointPattern);
    expect(Buffer.byteLength(owner.endpoint)).toBeLessThan(108);
  }
  expect(await owner.send()).toBe('startup entered');

  const rival = await starter(profile, 'explicit', undefined, alias);
  expect(rival.endpoint).toBe(owner.endpoint);
  expect(await rival.send()).toBe('EADDRINUSE');
  const independent = await starter(separate, 'profile');
  expect(independent.endpoint).not.toBe(owner.endpoint);
  expect(await independent.send()).toBe('startup entered');
  await closeStarter(independent);
  await closeStarter(owner);
}, processTimeout);

async function expectRefused(profile: string, endpoint: string) {
  const rival = await starter(profile, 'explicit');
  expect(rival.endpoint).toBe(endpoint);
  expect(await rival.send()).toBe('EADDRINUSE');
}

it('ownership survives folder switches with outside access off', async () => {
  const profile = temporaryProfile();
  const home = path.join(profile, 'Punchlist');
  const first = path.join(home, 'First shared folder');
  const second = path.join(home, 'Second shared folder');
  const host = await starter(profile, 'profile', 'folders');

  expect(await host.send()).toEqual({ active: null, saved: null });
  await expectRefused(profile, host.endpoint);
  expect(await host.send()).toEqual({ active: first, saved: first });
  expect(await host.send()).toEqual({ active: null, saved: first });
  await expectRefused(profile, host.endpoint);
  expect(await host.send()).toEqual({ active: second, saved: second });
  expect(await host.send()).toEqual({ active: second, saved: second });
  await expectRefused(profile, host.endpoint);

  const peer = await localSocket.connectLocal(host.endpoint);
  const closed = once(peer, 'close');
  const received: Buffer[] = [];
  peer.on('data', (chunk: Buffer) => received.push(chunk));
  await closed;
  expect(received).toEqual([]);
  await expectRefused(profile, host.endpoint);
  expect(await host.send()).toBe('started');
  expect(await host.send()).toBe('closed');
}, processTimeout);

it('preserves the startup error if closing the listener also fails', async () => {
  const install = resolveInstall({ appData: temporaryProfile(), env: {} });
  const close = vi.fn().mockRejectedValue(new Error('listener close failed'));
  const listen = vi.spyOn(localSocket, 'listenLocal').mockResolvedValue({ close });
  const failure = new Error('startup failed');
  try {
    await expect(startOwned(install, () => {
      throw failure;
    })).rejects.toBe(failure);
    expect(close).toHaveBeenCalledOnce();
  } finally {
    listen.mockRestore();
  }
}, processTimeout);

it('the default accept handler closes its peer without closing the owner', async () => {
  const install = resolveInstall({ appData: temporaryProfile(), env: {} });
  const tracked = new Set<PassThrough>();
  const close = vi.fn(async () => {});
  const listen = vi.spyOn(localSocket, 'listenLocal');
  let deliver: ((peer: PassThrough) => void) | undefined;
  listen.mockImplementation(async (_endpoint, accept) => {
    deliver = (peer) => {
      tracked.add(peer);
      peer.once('close', () => tracked.delete(peer));
      accept(peer);
    };
    return { close };
  });
  const peer = new PassThrough();
  const control = new PassThrough();
  try {
    const { owner } = await startOwned(install, () => 'ready');
    const disconnected = once(peer, 'close');
    deliver!(peer);
    expect(peer.destroyed).toBe(true);
    await disconnected;
    expect(tracked.size).toBe(0);
    expect(close).not.toHaveBeenCalled();

    const accept = vi.fn();
    const held = await startOwned(install, () => 'ready', accept);
    deliver!(control);
    expect(accept).toHaveBeenCalledExactlyOnceWith(control);
    expect(control.destroyed).toBe(false);
    expect(tracked).toEqual(new Set([control]));
    expect(close).not.toHaveBeenCalled();
    await held.owner.close();
    await owner.close();
  } finally {
    peer.destroy();
    control.destroy();
    listen.mockRestore();
  }
});

it('startOwned destroys peers by default', async () => {
  const install = resolveInstall({ appData: temporaryProfile(), env: {} });
  const endpoint = await ownershipEndpoint(install);
  endpoints.add(endpoint);
  const { owner } = await startOwned(install, () => undefined);
  try {
    const peer = await localSocket.connectLocal(endpoint);
    peer.resume();
    await once(peer, 'end');
  } finally {
    await owner.close();
  }
}, processTimeout);

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));
export const keepDefaultDeadlines = true;

it('does not list a folder again that its caller has listed, to check it can be used (#2275)', () => {
  const root = temporaryProfile();
  const listing = vi.spyOn(fs, 'readdirSync');
  try {
    expect(unusable(root, true)).toBeNull();
    expect(listing).not.toHaveBeenCalled();
    expect(unusable(root)).toBeNull();
    expect(listing).toHaveBeenCalledTimes(1);
  } finally {
    listing.mockRestore();
  }
});
