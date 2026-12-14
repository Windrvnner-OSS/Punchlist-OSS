import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import childProcess, { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { folderKeeper, saveSharedFolder } from '../../src/host/folderKeeper';
import { connectOrStart, launchArgs } from '../../src/host/connect';
import { resolveInstall } from '../../src/host/install';

import { control } from '../../src/control';
import { connectLocal } from '../../src/host/localSocket';
import { receivePublicHello } from '../../src/host/publicHello';
import { stageFileAtPath } from '../../src/host/stageFile';
import { resultValue } from '../../src/domain/result';
import { WIRE_VERSION } from '../../src/host/socketFrames';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';

vi.mock('../../src/control', async (original) => {
  const module = await original<typeof import('../../src/control')>();
  return { ...module, control: { ...module.control, host: { ...module.control.host } } };
});
vi.mock('../../src/host/localSocket', async (original) => ({
  ...await original<typeof import('../../src/host/localSocket')>(),
  connectLocal: vi.fn(),
}));
vi.mock('../../src/host/publicHello', () => ({ receivePublicHello: vi.fn() }));
vi.mock('node:fs/promises', async (original) => ({
  ...await original<typeof import('node:fs/promises')>(),
  readFile: vi.fn(),
}));

vi.setConfig(processDeadlines('testTimeout', 'hookTimeout'));

const homes: string[] = [];
afterEach(() => {
  installErrorNotes(undefined);
  Object.assign(control.host, { outsideAccess: false });
  vi.resetAllMocks();
  vi.restoreAllMocks();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
}, processTimeout);

function profile() {
  const home = mkdtempSync(path.join(tmpdir(), 'punchlist-launch-'));
  homes.push(home);
  const office = path.join(home, 'soffice');
  const install = resolveInstall({ appData: home, env: { PUNCHLIST_HOME: home } });
  return { home, office, install: { ...install, soffice: () => office } };
}

// #1739: Setup (sign-in and the folder) must work before any folder exists, for the outside client only.
test('an outside client may start a host with no saved folder, in setup mode', async () => {
  const { home, office, install } = profile();
  expect(await launchArgs(install)).toEqual([path.resolve(home), path.resolve(office), 'setup']);
});

test('a saved folder starts a normal host, and one that cannot be opened starts nothing', async () => {
  const { home, install } = profile();
  const folder = path.join(home, 'shared');
  mkdirSync(folder);
  saveSharedFolder(install.places().localPath, folder);
  expect(await launchArgs(install)).toHaveLength(2);
  rmSync(folder, { recursive: true });
  await expect(launchArgs(install)).rejects.toMatchObject({ code: 'ENOENT' });
}, processTimeout);

test.each(['chosen elsewhere', 'suggested OneDrive'])('a saved %s folder launches normally', async (location) => {
  const { home: root } = profile();
  const home = path.join(root, 'install');
  const oneDrive = path.join(root, 'OneDrive');
  mkdirSync(oneDrive);
  const install = {
    ...resolveInstall({ appData: root, env: { PUNCHLIST_HOME: home, OneDrive: oneDrive } }),
    soffice: () => path.join(root, 'soffice'),
  };
  const { localPath, suggested } = install.places();
  expect(suggested).not.toBeNull();
  const folder = location === 'suggested OneDrive' ? suggested! : path.join(root, 'team');
  mkdirSync(folder);
  saveSharedFolder(localPath, folder);
  expect(await launchArgs(install)).toEqual([home, install.soffice()]);
}, processTimeout);

test('a saved overlap launches setup and reports the selected path and private folder', async () => {
  const { home, install } = profile();
  const folder = path.join(home, 'shared');
  const { localPath } = install.places();
  mkdirSync(folder);
  saveSharedFolder(localPath, folder);
  const occupied = path.join(localPath, 'retargeted');
  renameSync(folder, occupied);
  symlinkSync(occupied, folder, 'junction');
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  expect(await launchArgs(install)).toEqual([home, install.soffice(), 'setup']);
  expect(notes[0]?.text).toContain(folder);
  expect(notes[0]?.text).toContain(localPath);
  expect(notes[0]?.text).toContain('punchlist team --folder <path>');
}, processTimeout);

test('no LibreOffice starts nothing', async () => {
  const { install } = profile();
  expect(await launchArgs({ ...install, soffice: () => null })).toBeNull();
});

// A LibreOffice reachable only through PATH starts the host: the real search runs, not a replaced one.
test('a LibreOffice found only on PATH is passed to the host', async () => {
  const { home } = profile();
  const onPath = '/opt/tools/soffice';
  const exists = (name: string) => name === onPath;
  const env = { PUNCHLIST_HOME: home, PATH: '/opt/tools' };
  const install = resolveInstall({ appData: home, env, platform: 'linux', exists });
  expect(await launchArgs(install)).toEqual([path.resolve(home), onPath, 'setup']);
});

// A PATH folder reached through a link and `..` is passed as written: resolving it as text would change its target.
test('the LibreOffice path found on PATH is not rewritten by the launcher', async () => {
  const { home } = profile();
  const exists = (name: string) => name === '/opt/link/../soffice';
  const env = { PUNCHLIST_HOME: home, PATH: '/opt/link/..' };
  const install = resolveInstall({ appData: home, env, platform: 'linux', exists });
  expect((await launchArgs(install))?.[1]).toBe('/opt/link/../soffice');
});

const leafText = 'Échec wire-741.\nRetry wire-742.';
const transportError = (message: string) => new Error(message, {
  cause: Object.assign(new Error(leafText), { provider: 'Stand-in', model: 'fixture-model' }),
});

function outsideAccess() {
  Object.assign(control.host, { outsideAccess: true });
}

function acceptFakePeer(peer: Duplex) {
  vi.mocked(connectLocal).mockResolvedValue(peer as Awaited<ReturnType<typeof connectLocal>>);
  vi.mocked(receivePublicHello).mockResolvedValue({
    kind: 'publicHostHello', version: WIRE_VERSION, installId: 'profile', epoch: 'epoch', build: 'unbuilt', proof: '',
  });
}

test.each(['send', 'receive', 'EOF'])('pending catalog requests settle when %s ends the connection', async (way) => {
  outsideAccess();
  const { install } = profile();
  const error = transportError('Transport failed');
  const peer = new Duplex({
    read() {},
    write(_chunk, _encoding, done) {
      done(way === 'send' ? error : undefined);
    },
  });
  acceptFakePeer(peer);
  const connection = resultValue(await connectOrStart(install));
  try {
    const pending = [connection.catalog.describe(), connection.catalog.describe()];
    if (way === 'receive') peer.destroy(error);
    if (way === 'EOF') peer.push(null);
    const message = way === 'EOF' ? 'The Punchlist host connection closed.'
      : `The Punchlist host connection closed. (Stand-in (fixture-model): Transport failed: ${leafText})`;
    for (const result of await Promise.all(pending)) {
      expect(result).toEqual({ ok: false, error: { kind: 'unreachable', message } });
    }
  } finally {
    await connection.close();
  }
});

test('a hello timeout stays busy and keeps its exact diagnostic', async () => {
  outsideAccess();
  const { install } = profile();
  const peer = new Duplex({ read() {} });
  vi.mocked(connectLocal).mockResolvedValue(peer as Awaited<ReturnType<typeof connectLocal>>);
  const timeout = Object.assign(transportError('Hello deadline'), { code: 'ETIMEDOUT' });
  vi.mocked(receivePublicHello).mockRejectedValue(timeout);
  expect(await connectOrStart(install)).toMatchObject({
    ok: false, error: {
      reason: 'busy', message: expect.stringContaining(`Stand-in (fixture-model): Hello deadline: ${leafText}`),
    },
  });
});

test('a LibreOffice discovery exception is unavailable, not a missing-install instruction', async () => {
  outsideAccess();
  const { install } = profile();
  vi.mocked(connectLocal).mockRejectedValue(Object.assign(new Error('No owner'), { code: 'ENOENT' }));
  const soffice = () => { throw transportError('Office discovery failed'); };
  const result = await connectOrStart({ ...install, soffice });
  expect(result).toMatchObject({
    ok: false, error: {
      reason: 'unavailable',
      message: expect.stringContaining(
        `Stand-in (fixture-model): Could not determine the Punchlist host launch arguments: `
        + `Office discovery failed: ${leafText}`,
      ),
    },
  });
  expect(result).not.toMatchObject({ error: { message: expect.stringContaining('Install LibreOffice') } });
});

test('a child bootstrap rejection keeps each cause once in the unavailable result', async () => {
  outsideAccess();
  const { install } = profile();
  vi.mocked(connectLocal).mockRejectedValue(Object.assign(new Error('No owner'), { code: 'ENOENT' }));
  const child = Object.assign(new EventEmitter(), { unref() {}, connected: false });
  vi.spyOn(childProcess, 'fork').mockImplementation(() => {
    setImmediate(() => child.emit('error', transportError('Child IPC failed')));
    return child as ChildProcess;
  });
  const result = await connectOrStart(install);
  expect(result).toMatchObject({
    ok: false, error: {
      reason: 'unavailable',
      message: expect.stringMatching(/Waiting for the Punchlist host to say hello failed\.[\s\S]+Child IPC failed/),
    },
  });
  if (result.ok) throw new Error('Expected the launch to fail');
  expect(result.error.message.split(leafText)).toHaveLength(2);
  expect(result.error.message.split('Stand-in (fixture-model)')).toHaveLength(2);
  expect(result.error.message.split('Child IPC failed')).toHaveLength(2);
});

test('a staging read keeps the original nested diagnostic', async () => {
  const stageFile = vi.fn();
  vi.mocked(readFile).mockRejectedValue(transportError('Read refused'));
  expect(await stageFileAtPath({ catalog: { stageFile } }, '/fixture.pdf')).toEqual({
    ok: false, error: { kind: 'failed', message: `Stand-in (fixture-model): Read refused: ${leafText}` },
  });
  expect(stageFile).not.toHaveBeenCalled();
});

test('a write failure arriving after a read failure is recorded separately', async () => {
  outsideAccess();
  const { install } = profile();
  let finishWrite: ((error: Error) => void) | undefined;
  const peer = new Duplex({
    read() {},
    write(_chunk, _encoding, done) {
      finishWrite = done;
    },
  });
  acceptFakePeer(peer);
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  const connection = resultValue(await connectOrStart(install));
  try {
    const pending = connection.catalog.describe();
    peer.destroy(transportError('Read failed first'));
    expect(await pending).toMatchObject({ error: { message: expect.stringContaining('Read failed first') } });
    finishWrite?.(transportError('Write failed second'));
    await new Promise<void>((done) => { setImmediate(done); });
    expect(notes.map(({ text }) => text)).toContain(`Stand-in (fixture-model): Write failed second: ${leafText}`);
  } finally {
    await connection.close();
    installErrorNotes(undefined);
  }
});

test('a synchronous launcher failure stays failed with its original cause', async () => {
  outsideAccess();
  const { install } = profile();
  vi.mocked(connectLocal).mockRejectedValue(Object.assign(new Error('No owner'), { code: 'ENOENT' }));
  vi.spyOn(childProcess, 'fork').mockImplementation(() => { throw transportError('Fork failed'); });
  expect(await connectOrStart(install)).toEqual({
    ok: false, error: {
      kind: 'failed', message: `Could not start the Punchlist host: Stand-in (fixture-model): Fork failed: ${leafText}`,
    },
  });
});

test('a client closing its own connection does not report a transport error', async () => {
  outsideAccess();
  const { install } = profile();
  const peer = new Duplex({ read() {} });
  acceptFakePeer(peer);
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  try {
    await resultValue(await connectOrStart(install)).close();
    await new Promise<void>((done) => { setImmediate(done); });
    expect(notes).toEqual([]);
  } finally {
    installErrorNotes(undefined);
  }
});

test('a saved folder whose path cannot be inspected refuses launch with its cause', async () => {
  const { home, install } = profile();
  const folder = path.join(home, 'shared');
  const { localPath } = install.places();
  mkdirSync(folder);
  saveSharedFolder(localPath, folder);

  const denied = Object.assign(new Error('EACCES: Punchlist folder inspection denied'), { code: 'EACCES' });
  const realpath = realpathSync.native;
  vi.spyOn(realpathSync, 'native').mockImplementation((file, options) => {
    if (file === folder) throw denied;
    return realpath(file, options);
  });

  const launch = launchArgs(install);
  await expect(launch).rejects.toMatchObject({ code: 'EACCES' });
  await expect(launch).rejects.toHaveProperty('cause.cause', denied);
  const keeper = folderKeeper({ localPath, start() { throw new Error('Unexpected runtime start'); } });
  expect(await keeper.openReady()).toBe(false);
  expect(keeper.state()).toEqual({ path: folder, missing: expect.stringContaining(denied.message) });
}, processTimeout);
