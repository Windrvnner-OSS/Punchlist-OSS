import fs from 'node:fs';
import { processDeadlines } from '../setup/processDeadlines';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { closeWithin, saveSharedFolder } from '../../src/host/folderKeeper';
import { inTouchWith, machineIdentity, placesFor, syncedFolders, teamFolders } from '../../src/host/platform';
import { resolveInstall } from '../../src/host/install';
import { processTimeout } from './hostLifecycleHarness';

const roots: string[] = [];
function tmp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'punchlist-platform-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
}, processTimeout);

it('a folder change can time out while the previous backend is still closing', async () => {
  expect(await closeWithin({ close: async () => undefined }, 1000)).toBe(true);
  expect(await closeWithin({ close: () => Promise.reject(new Error('x')) }, 1000)).toBe(true);
  expect(await closeWithin({ close: () => new Promise<void>(() => undefined) }, 30)).toBe(false);
});

it('has no shared folder until one is connected, and suggests the one in OneDrive', () => {
  const base = tmp();
  const first = placesFor(base, { OneDriveCommercial: '/od-work', OneDrive: '/od' }, (p) => p === '/od');
  expect(first.sharedPath).toBeNull(); expect(first.suggested).toBe(path.join('/od', 'Punchlist'));   // the work account's first, if it is there
  expect(placesFor(base, {}, () => true).suggested).toBeNull();
  saveSharedFolder(path.join(base, 'local'), '/team/Punchlist');
  const p = placesFor(base, { OneDrive: '/od' }, () => false);
  expect(p).toEqual({ localPath: path.join(base, 'local'), workPath: path.join(base, 'work'), libreOfficeProfile: path.join(base, 'libreoffice'), sharedPath: '/team/Punchlist', suggested: null });
}, processTimeout);

it('keeps the other settings when the shared folder is saved', () => {
  const local = path.join(tmp(), 'local'); fs.mkdirSync(local, { recursive: true });
  fs.writeFileSync(path.join(local, 'settings.json'), JSON.stringify({ indexAtOnce: 5 }));
  saveSharedFolder(local, '/a'); saveSharedFolder(local, '/b');
  expect(JSON.parse(fs.readFileSync(path.join(local, 'settings.json'), 'utf8'))).toEqual({ indexAtOnce: 5, sharedFolder: '/b' });
}, processTimeout);

it('reads the folders OneDrive syncs from team sites, and treats only a missing key as absent', async () => {
  const out = '\r\nHKEY_CURRENT_USER\\Software\\SyncEngines\\Providers\\OneDrive\\a1\r\n    MountPoint    REG_SZ    C:\\Users\\x\\Team\\Deals - Documents\r\n\r\n'
    + 'HKEY_CURRENT_USER\\Software\\SyncEngines\\Providers\\OneDrive\\b2\r\n    MountPoint    REG_SZ    C:\\Users\\x\\Team\\Punchlist\r\n';
  expect(await syncedFolders('win32', async () => out)).toEqual(['C:\\Users\\x\\Team\\Deals - Documents', 'C:\\Users\\x\\Team\\Punchlist']);
  const missing = Object.assign(new Error('ERROR: The system was unable to find the specified registry key'), {
    code: 1,
  });
  expect(await syncedFolders('win32', () => Promise.reject(missing))).toEqual([]);
  expect(await syncedFolders('linux', async () => out)).toEqual([]);
});

it('finds the Punchlist folders that already hold the team\'s records, in OneDrive and in synced libraries', async () => {
  const root = tmp(); const at = (...p: string[]) => path.join(root, ...p);
  const records = (dir: string, name = 'changes-a1-_-0001.jsonl') => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), ''); };
  records(at('OneDrive - Firm', 'Punchlist'));                                       // a shortcut added to My files
  fs.mkdirSync(at('OneDrive', 'Punchlist'), { recursive: true });                    // a Punchlist folder with nothing of the app's in it
  records(at('Team', 'Punchlist'));                                                  // a synced folder that is the Punchlist folder itself
  records(at('Team', 'Library', 'Punchlist'), 'notes.txt');                          // something else called Punchlist
  const env = { OneDriveCommercial: at('OneDrive - Firm'), OneDrive: at('OneDrive') };
  expect(await teamFolders([at('Team', 'Punchlist'), at('Team', 'Library'), at('Gone')], env)).toEqual([at('OneDrive - Firm', 'Punchlist'), at('Team', 'Punchlist')]);
  expect(await teamFolders([], {})).toEqual([]);
}, processTimeout);

it('dedupes OneDrive folder candidates by case even without Windows registry discovery', async () => {
  const root = tmp();
  const first = path.join(root, 'Firm', 'Punchlist');
  const alias = path.join(root, 'firm', 'Punchlist');
  for (const dir of [first, alias]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'changes-a1-_-0001.jsonl'), '');
  }
  const env = { OneDriveCommercial: path.dirname(first), OneDrive: path.dirname(alias) };
  const install = resolveInstall({ appData: root, env, platform: 'linux' });
  expect(await install.findTeamFolders()).toEqual([first]);
}, processTimeout);

it('reads the Windows machine id and user SID, and gives nothing rather than fail', () => {
  const run = (file: string) => file === 'reg' ? '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    1b2c-33\r\n' : '"pc\\jdoe","S-1-5-21-1-2-3-1001"\r\n';
  expect(machineIdentity('win32', run)).toEqual({ id: '1b2c-33', owner: '1b2c-33:S-1-5-21-1-2-3-1001' });
  expect(machineIdentity('win32', () => { throw new Error('no reg'); })).toEqual({ id: '', owner: '' });
});

it('keeps the Windows machine id when the Windows user cannot be read', () => {
  const run = (file: string, args: string[]) => {
    if (file === 'reg' && args.join(' ') === 'query HKLM\\SOFTWARE\\Microsoft\\Cryptography /v MachineGuid') {
      return '    MachineGuid    REG_SZ    1b2c-33\r\n';
    }
    throw new Error('Cannot read user');
  };
  expect(machineIdentity('win32', run)).toEqual({ id: '1b2c-33', owner: '' });
});

it('is in touch only while the shared folder is there and OneDrive runs, and asks again after 30 seconds', () => {
  const shared = tmp(); let t = 0; let running = true; let asked = 0;
  const run = () => { asked++; return running ? '"OneDrive.exe","1234","Console","1","90,000 K"' : 'INFO: No tasks are running which match the specified criteria.'; };
  const touch = inTouchWith(shared, 'win32', run, () => t);
  expect(touch()).toBe(true); running = false; expect(touch()).toBe(true); expect(asked).toBe(1);
  t = 30_000; expect(touch()).toBe(false);
  expect(inTouchWith(path.join(shared, 'gone'), 'linux')()).toBe(false);
}, processTimeout);

it('finds LibreOffice for an install: bundled in its home first, then installed, then on PATH', () => {
  const home = '/data/Punchlist';
  const bundled = '/data/Punchlist/runtime/libreoffice/program/soffice';
  const present = new Set(['/usr/bin/soffice', bundled, '/opt/tools/soffice']);
  const exists = (name: string) => present.has(name);
  const env = { PUNCHLIST_HOME: home, PATH: '/opt/tools' };
  const install = () => resolveInstall({ appData: '/data', env, platform: 'linux', exists });
  expect(install().soffice()).toBe(bundled);
  present.delete(bundled);
  expect(install().soffice()).toBe('/usr/bin/soffice');
  present.delete('/usr/bin/soffice');
  expect(install().soffice()).toBe('/opt/tools/soffice');
  present.clear();
  expect(install().soffice()).toBeNull();
});

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;

it('rejects failed registry discovery rather than returning an empty list', async () => {
  const denied = Object.assign(new Error('Registry denied', { cause: new Error('EACCES registry-44') }), { code: 1 });
  await expect(syncedFolders('win32', () => Promise.reject(denied))).rejects.toMatchObject({ cause: denied });
});

it('rejects an incomplete team folder list when a candidate cannot be read', async () => {
  const root = tmp();
  const dir = path.join(root, 'Punchlist');
  const denied = Object.assign(new Error(`EACCES: ${dir}`), { code: 'EACCES' });
  const read = vi.spyOn(fs.promises, 'readdir').mockRejectedValueOnce(denied);
  try {
    await expect(teamFolders([root], {})).rejects.toMatchObject({ cause: denied });
  } finally {
    read.mockRestore();
  }
}, processTimeout);
