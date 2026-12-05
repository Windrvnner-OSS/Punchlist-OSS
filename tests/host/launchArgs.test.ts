// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { saveSharedFolder } from '../../src/desktop/host';
import { launchArgs } from '../../src/host/connect';
import { resolveInstall } from '../../src/host/install';

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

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
  expect(await launchArgs(install, 'outside')).toEqual([path.resolve(home), path.resolve(office), 'setup']);
});

test('the desktop client still needs a saved folder', async () => {
  expect(await launchArgs(profile().install, 'desktop')).toBeNull();
});

test('a saved folder starts a normal host, and one that cannot be opened starts nothing', async () => {
  const { home, install } = profile();
  const folder = path.join(home, 'shared');
  mkdirSync(folder);
  saveSharedFolder(install.places().localPath, folder);
  expect(await launchArgs(install, 'outside')).toHaveLength(2);
  rmSync(folder, { recursive: true });
  expect(await launchArgs(install, 'outside')).toBeNull();
});

test('no LibreOffice starts nothing', async () => {
  const { install } = profile();
  expect(await launchArgs({ ...install, soffice: () => null }, 'outside')).toBeNull();
});
