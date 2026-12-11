import { execFile, execFileSync, type ToolExecFile } from '../backend/toolProcess';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { control } from '../control';
import type { Backend } from '../backend/compose';
import { resolvedHostPathKey } from '../backend/hostPath';
import { hasTeamRecords } from '../backend/teamFolderFiles';

import { savedFolder, savedFolderOverlap } from './folderKeeper';
import { chained, expected, isKind } from '../domain/errors';
import { noted } from '../ports/errorNotes';
/** The folder inside a person's OneDrive that holds the team's shared records. */
export const SHARED_FOLDER = control.host.sharedFolder;
/** how often the model service's file store is checked and trimmed to its limit (host.trimEvery) */
export const TRIM_EVERY_MS = control.host.trimEvery;
export function startTrim(backend: Pick<Backend, 'trim'>): () => void {
  const trim = () => void backend.trim().catch((error) => noted(error, 'trimming the model service files'));
  const timer = setInterval(trim, TRIM_EVERY_MS);
  return () => clearInterval(timer);
}
/** how long a look at whether OneDrive is running is trusted: the checks ask often */
const IN_TOUCH_MS = 30_000;

/**
 * Where this PC keeps the app's files. `base` is this PC's own app folder (LocalAppData\Punchlist on Windows).
 * `sharedPath` is the shared folder a person connected on this PC (`sharedFolder` in its settings.json, the file that
 * also holds `indexAtOnce`), or null until they have. `suggested` is the Punchlist folder in the person's OneDrive (the
 * work account's first), offered when OneDrive is on this PC.
 */
export interface Places {
  localPath: string;
  workPath: string;
  libreOfficeProfile: string;
  sharedPath: string | null;
  suggested: string | null;
}

export function placesFor(
  base: string, env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = fs.existsSync,
): Places {
  const localPath = path.join(base, 'local');
  const oneDrive = oneDrives(env).find((d) => exists(d));
  return {
    localPath, workPath: path.join(base, 'work'), libreOfficeProfile: path.join(base, 'libreoffice'),
    sharedPath: savedFolder(localPath),
    suggested: oneDrive ? path.join(oneDrive, SHARED_FOLDER) : null,
  };
}

/** The install's private folders, including the parents of temporary and staged work. */
export const otherPrivateRoots = (places: Places, preferencesPath: string) =>
  [places.workPath, places.libreOfficeProfile, preferencesPath];

export function savedSharedFolderProblem(places: Places, preferencesPath: string): string | null {
  return savedFolderOverlap(
    places.sharedPath, [places.localPath, ...otherPrivateRoots(places, preferencesPath)],
  );
}

/** the person's OneDrive folders as Windows names them, the work account's first */
const oneDrives = (env: NodeJS.ProcessEnv) =>
  [env.OneDriveCommercial, env.OneDrive, env.OneDriveConsumer].filter((folder): folder is string => !!folder);
/** `reg query` exits with 1 and says so when a PC has no OneDrive sync entries at all, which is a normal PC. */
function registryKeyMissing(error: unknown): boolean {
  const failure = error as { code?: unknown; message?: unknown } | null;
  return failure?.code === 1 && /unable to find the specified registry/i.test(String(failure.message));
}

/**
 * The folders OneDrive syncs on this PC besides the person's own OneDrive: each team site library or folder they chose
 * to sync, as Windows keeps them under HKCU\Software\SyncEngines\Providers\OneDrive (a MountPoint for each). Empty
 * when the registry key is absent.
 */
export async function syncedFolders(
  platform = process.platform, run?: (file: string, args: string[]) => Promise<string>, launch: ToolExecFile = execFile,
): Promise<string[]> {
  if (platform !== 'win32') return [];
  try {
    const key = 'HKCU\\Software\\SyncEngines\\Providers\\OneDrive';
    const args = ['query', key, '/s', '/v', 'MountPoint'];
    const text = await (run ? run('reg', args) : quietly('reg', args, launch));
    return [...text.matchAll(/MountPoint\s+REG_SZ\s+(.+?)\s*$/gim)].map((match) => match[1]);
  } catch (error) {
    if (registryKeyMissing(error)) return [];
    throw chained('Could not read the synced OneDrive folders', error);
  }
}

// Only missing candidates are skipped. Other discovery failures keep their cause.
async function candidateHasTeamRecords(dir: string): Promise<boolean> {
  try {
    return hasTeamRecords(await fs.promises.readdir(dir, { withFileTypes: true }));
  } catch (error) {
    if (!isKind(error, 'ENOENT', 'ENOTDIR')) {
      throw chained(`Could not read the Punchlist folder candidate ${dir}`, error);
    }
    expected(error, 'ENOENT', 'ENOTDIR');
    return false;
  }
}

/**
 * The Punchlist folders on this PC that already hold the team's records: the one in each OneDrive folder (where a
 * shortcut added with "Add shortcut to My files" shows up), in each synced library, or a synced Punchlist folder itself.
 * Each is listed once, in that order.
 */
export async function teamFolders(synced: string[], env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const root of [...oneDrives(env), ...synced]) {
    const child = path.join(root, SHARED_FOLDER);
    const isTeamFolder = path.basename(root).toLowerCase() === SHARED_FOLDER.toLowerCase();
    const candidates = isTeamFolder ? [root, child] : [child];
    for (const dir of candidates) {
      // OneDrive discovery folds case even on hosts without Windows registry discovery.
      const key = resolvedHostPathKey(dir, 'win32');
      if (seen.has(key)) continue;
      seen.add(key);
      if (await candidateHasTeamRecords(dir)) out.push(dir);
    }
  }
  return out;
}

/** Run a command quietly without holding up the main process. */
const quietly = (file: string, args: string[], launch: ToolExecFile) => new Promise<string>((done, failed) => {
  launch(file, args, { encoding: 'utf8', windowsHide: true, timeout: 10_000 }, (error, out) => {
    if (error) failed(error);
    else done(out);
  });
});
const quiet = (file: string, args: string[]) => execFileSync(file, args, {
  encoding: 'utf8', windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'],
});

/**
 * Who this install belongs to: on Windows the machine's MachineGuid and the Windows user's SID, so a folder copied to
 * another PC or user is a new install (logRepository's `machine`). Elsewhere, the machine id and the user id. Empty if
 * neither can be read, which turns the copied-install check off rather than stopping the app.
 */
export function machineIdentity(platform = process.platform, run = quiet): string {
  try {
    if (platform === 'win32') {
      const key = 'HKLM\\SOFTWARE\\Microsoft\\Cryptography';
      const machine = run('reg', ['query', key, '/v', 'MachineGuid']);
      const user = run('whoami', ['/user', '/fo', 'csv', '/nh']);
      const guid = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(machine)?.[1];
      const sid = /(S-1-[\d-]+)/.exec(user)?.[1];
      return guid && sid ? `${guid}:${sid}` : '';
    }
    const id = fs.readFileSync('/etc/machine-id', 'utf8').trim();
    return id ? `${id}:${os.userInfo().uid}` : '';
  } catch (error) {
    noted(error, 'reading the machine identity');
    return '';
  }
}

/**
 * Whether this PC's files are in touch with the shared folder: the folder can be reached and, on Windows, OneDrive is
 * running. A paused OneDrive cannot be told from a running one from outside it, so that case reads as in touch.
 * The answer is kept for 30 seconds.
 */
export function inTouchWith(sharedPath: string, platform = process.platform, run = quiet, now = () => Date.now()) {
  let last = { at: -Infinity, value: true };
  return (): boolean => {
    if (now() - last.at < IN_TOUCH_MS) return last.value;
    let value = fs.existsSync(sharedPath);
    if (value && platform === 'win32') {
      try {
        const tasks = run('tasklist', ['/fi', 'IMAGENAME eq OneDrive.exe', '/fo', 'csv', '/nh']);
        value = /OneDrive\.exe/i.test(tasks);
      } catch (error) {
        noted(error, 'checking whether OneDrive is running');
        // a failed process check does not mark a reachable folder offline
      }
    }
    last = { at: now(), value };
    return value;
  };
}
