// The app's own folders and files are private to their owner (modes need POSIX; Windows has the folder's own rules).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { composeBackend } from '../../src/backend/compose';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { StandInService } from '../../src/backend/service';
import { saveOpenedDeal } from '../../src/cli/current';
import { fileSession } from '../../src/host/chatgptSession';
import { saveSharedFolder } from '../../src/host/folderKeeper';
import { resolveInstall } from '../../src/host/install';
import { installIdentity } from '../../src/host/ownership';

const posix = process.platform === 'win32' ? describe.skip : describe;
const modeOf = (file: string) => fs.statSync(file).mode & 0o777;
let root = '';
let umask = 0;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'private-files-'));
  umask = process.umask(0o022);
});
afterEach(() => {
  process.umask(umask);
  fs.rmSync(root, { recursive: true, force: true });
});

posix('a private folder', () => {
  it('is made owner-only, with every folder made on the way', () => {
    const dir = path.join(root, 'a', 'b', 'local');
    nodeFolder(dir);
    for (const made of [path.join(root, 'a'), path.join(root, 'a', 'b'), dir]) expect(modeOf(made)).toBe(0o700);
  });

  it('keeps what it writes, appends and claims owner-only', () => {
    const dir = path.join(root, 'local');
    const folder = nodeFolder(dir);
    folder.write('whole.json', '{}');
    folder.append('log.jsonl', 'x\n');
    folder.createExclusive('claim');
    for (const name of ['whole.json', 'log.jsonl', 'claim']) expect(modeOf(path.join(dir, name))).toBe(0o600);
  });

  it('is made with the default modes when it is the shared team folder', () => {
    const dir = path.join(root, 'shared');
    const folder = nodeFolder(dir, undefined, 'shared');
    folder.write('whole.json', '{}');
    folder.append('log.jsonl', 'x\n');
    expect(modeOf(dir)).toBe(0o755);
    expect(modeOf(path.join(dir, 'whole.json'))).toBe(0o644);
    expect(modeOf(path.join(dir, 'log.jsonl'))).toBe(0o644);
  });

  it('holds the program state file from the moment it exists, never at the default mode', () => {
    const home = path.join(root, 'home');
    const seen: number[] = [];
    const real = fs.renameSync;
    fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      seen.push(modeOf(String(from)));
      return real(from, to);
    }) as typeof fs.renameSync;
    try {
      saveOpenedDeal(home, 'deal-1');
    } finally {
      fs.renameSync = real;
    }
    expect(seen).toEqual([0o600]);
    expect(modeOf(path.join(home, 'cli.json'))).toBe(0o600);
  });

});

posix('the places the program and the host keep their files', () => {
  it('is the install home the host makes before it takes the endpoint', async () => {
    const home = path.join(root, 'cfg', 'Punchlist');
    await installIdentity(resolveInstall({ appData: root, env: { PUNCHLIST_HOME: home } }));
    expect(modeOf(home)).toBe(0o700);
    expect(modeOf(path.join(root, 'cfg'))).toBe(0o700);
  });

  it('is the folder the saved sign-in is kept in', () => {
    const file = path.join(root, 'home', 'local', 'account-session.json');
    fileSession(file).write({ hostId: 'urn:uuid:1' });
    expect(modeOf(path.dirname(file))).toBe(0o700);
    expect(modeOf(file)).toBe(0o600);
  });

  it('is the local folder the chosen shared folder is saved in', () => {
    const local = path.join(root, 'home', 'local');
    saveSharedFolder(local, path.join(root, 'team'));
    expect(modeOf(local)).toBe(0o700);
    expect(modeOf(path.join(local, 'settings.json'))).toBe(0o600);
  });

  it('is left to the sync client: the backend makes the shared team folder with the default modes', async () => {
    const backend = composeBackend({
      sharedPath: path.join(root, 'shared'),
      localPath: path.join(root, 'local'),
      workPath: path.join(root, 'work'),
      label: 'This PC',
      user: () => 'adoe',
      service: new StandInService(),
    });
    try {
      expect(modeOf(path.join(root, 'shared'))).toBe(0o755);
      expect(modeOf(path.join(root, 'local'))).toBe(0o700);
    } finally {
      await backend.close();
    }
  });
});
