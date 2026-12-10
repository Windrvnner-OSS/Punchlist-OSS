// @vitest-environment node
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { saveSharedFolder } from '../../src/host/folderKeeper';
import { launchArgs } from '../../src/host/connect';
import { resolveInstall } from '../../src/host/install';

vi.setConfig({ testTimeout: processTimeout, hookTimeout: processTimeout });

const homes: string[] = [];
afterEach(() => {
  installErrorNotes(undefined);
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
  expect(await launchArgs(install)).toBeNull();
});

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
});

test('a saved folder that cannot be opened is recorded with the error behind it', async () => {
  const { home, install } = profile();
  const folder = path.join(home, 'shared');
  mkdirSync(folder);
  saveSharedFolder(install.places().localPath, folder);
  rmSync(folder, { recursive: true });
  const notes: ErrorNote[] = [];
  installErrorNotes((note) => notes.push(note));
  expect(await launchArgs(install)).toBeNull();
  expect(notes.map((note) => note.what)).toEqual(['working out the host launch arguments']);
  expect(notes[0].text).toContain('ENOENT');
});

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
});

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
