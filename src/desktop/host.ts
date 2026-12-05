/**
 * The desktop app's main-process helpers that need no Electron: serving the bridge, and what the shell supplies to the
 * backend about this PC (where its folders are, who it is, whether OneDrive is in touch, where LibreOffice is).
 * Kept apart from main.ts so that the tests can run them on Node.
 */
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BRIDGED, type Available, type ServiceName } from '../shell/bridge';
import { control } from '../control';
import type { Backend } from '../backend/compose';
import type { windowStorage } from '../backend/windowStorage';
import type { KeptImports } from '../ports';
import { ok, fail } from '../domain/result';

import { savedFolder } from './folderKeeper';
export {
  CHANGE_WAIT_MS, CLOSE_WAIT_MS, REOPEN_EVERY_MS, closeWithin, folderKeeper, plainReason,
  saveSharedFolder, unusable,
} from './folderKeeper';

/** the folder inside the person's OneDrive that holds the team's shared records (the control file's desktop.sharedFolder) */
export const SHARED_FOLDER = control.desktop.sharedFolder;
/** how often the model service's file store is checked and trimmed to its limit (desktop.trimEvery) */
export const TRIM_EVERY_MS = control.desktop.trimEvery;
export function startTrim(backend: Pick<Backend, 'trim'>): () => void {
  const timer = setInterval(() => { void backend.trim().catch(() => undefined); }, TRIM_EVERY_MS);
  return () => clearInterval(timer);
}
/** how long a look at whether OneDrive is running is trusted: the checks ask often */
const IN_TOUCH_MS = 30_000;

type Services = Partial<Record<ServiceName, object | undefined>>;
type Method = (...args: unknown[]) => unknown;

/**
 * The main process's end of the bridge. `describe` lists what the backend has, out of what the bridge allows; `call`
 * runs one allowed method. A method that throws (the ports say none should) is answered as a failure, never a rejection,
 * so the window can tell "the backend failed" from "the backend could not be reached".
 */
export function serve(services: Services) {
  const method = (service: string, name: string): Method | null => {
    if (!Object.hasOwn(BRIDGED, service) || !(BRIDGED[service as ServiceName] as readonly string[]).includes(name)) return null;
    const s = services[service as ServiceName] as Record<string, unknown> | undefined;
    return s && typeof s[name] === 'function' ? (s[name] as Method).bind(s) : null;
  };
  const refused = (service: string, name: string) => fail({
    kind: 'failed', message: `The window asked for ${service}.${name}, which the app does not offer.`,
  });
  const invoke = (service: string, name: string, args: unknown) => {
    const run = method(service, name);
    return run && Array.isArray(args) ? run(...args) : refused(service, name);
  };
  const refusedCall = (error: unknown) => fail({
    kind: 'failed', message: error instanceof Error ? error.message : String(error),
  });
  return {
    describe(): Available {
      const out: Available = {};
      for (const s of Object.keys(BRIDGED) as ServiceName[]) if (services[s]) out[s] = (BRIDGED[s] as readonly string[]).filter((m) => method(s, m));
      return out;
    },
    async call(service: string, name: string, args: unknown): Promise<unknown> {
      try { return await invoke(service, name, args); } catch (error) { return refusedCall(error); }
    },
    persist(service: string, name: string, args: unknown): unknown {
      const offered = (service === 'local' && name === 'put') || (service === 'keptImports' && name === 'write');
      if (!offered) return refused(service, name);
      try { return invoke(service, name, args); } catch (error) { return refusedCall(error); }
    },
  };
}

export function windowServices({ local, keptImports, warnings }: ReturnType<typeof windowStorage>) {
  return {
    local: { snapshot: local.snapshot, put: local.put, warnings: () => ok([...warnings]) },
    keptImports: {
      async read() { return ok(await keptImports.read(() => {})); },
      write(...args: Parameters<KeptImports['write']>) {
        const before = warnings.length;
        const saved = keptImports.write(...args);
        return ok({ saved, warnings: warnings.slice(before) });
      },
    },
  };
}

/**
 * Where this PC keeps the app's files. `base` is this PC's own app folder (LocalAppData\Punchlist on Windows).
 * `sharedPath` is the shared folder a person connected on this PC (`sharedFolder` in its settings.json, the file that
 * also holds `indexAtOnce`), or null until they have. `suggested` is the Punchlist folder in the person's OneDrive (the
 * work account's first), offered when OneDrive is on this PC.
 */
export interface Places { localPath: string; workPath: string; libreOfficeProfile: string; sharedPath: string | null; suggested: string | null }

export function placesFor(base: string, env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = fs.existsSync): Places {
  const localPath = path.join(base, 'local');
  const oneDrive = oneDrives(env).find((d) => exists(d));
  return {
    localPath, workPath: path.join(base, 'work'), libreOfficeProfile: path.join(base, 'libreoffice'),
    sharedPath: savedFolder(localPath),
    suggested: oneDrive ? path.join(oneDrive, SHARED_FOLDER) : null,
  };
}

/** the person's OneDrive folders as Windows names them, the work account's first */
const oneDrives = (env: NodeJS.ProcessEnv) => [env.OneDriveCommercial, env.OneDrive, env.OneDriveConsumer].filter((d): d is string => !!d);
/** whether a folder is inside one of the person's OneDrive folders, which is what keeps it in sync with the other PCs */
export function inOneDrive(folder: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const norm = (p: string) => path.resolve(p).toLowerCase() + path.sep;
  return oneDrives(env).some((d) => norm(folder).startsWith(norm(d)));
}
/**
 * The folders OneDrive syncs on this PC besides the person's own OneDrive: each team site library or folder they chose
 * to sync, as Windows keeps them under HKCU\Software\SyncEngines\Providers\OneDrive (a MountPoint for each). Empty
 * when there are none or they cannot be read.
 */
export async function syncedFolders(platform = process.platform, run: (file: string, args: string[]) => Promise<string> = quietly): Promise<string[]> {
  if (platform !== 'win32') return [];
  try { return [...(await run('reg', ['query', 'HKCU\\Software\\SyncEngines\\Providers\\OneDrive', '/s', '/v', 'MountPoint'])).matchAll(/MountPoint\s+REG_SZ\s+(.+?)\s*$/gim)].map((m) => m[1]); }
  catch { return []; }
}

/** a file of the app's records, as logRepository names them */
const RECORDS = /^changes-.+\.jsonl$/;

export function hasTeamRecords(entries: fs.Dirent[]): boolean {
  return entries.some((entry) => entry.isFile() && RECORDS.test(entry.name));
}

/**
 * The Punchlist folders on this PC that already hold the team's records: the one in each OneDrive folder (where a
 * shortcut added with "Add shortcut to My files" shows up) and in each synced library, or a synced folder that is itself
 * the Punchlist folder. Each is listed once, in that order.
 */
export async function teamFolders(synced: string[], env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const root of [...oneDrives(env), ...synced]) {
    const child = path.join(root, SHARED_FOLDER);
    const candidates = path.basename(root).toLowerCase() === SHARED_FOLDER.toLowerCase() ? [root, child] : [child];
    for (const dir of candidates) {
      const key = path.resolve(dir).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        if (hasTeamRecords(entries)) out.push(dir);
      } catch { /* not there */ }
    }
  }
  return out;
}

/** as `quiet`, without holding up the main process (and so the window) while it runs: for what the connect page asks every few seconds */
const quietly = (file: string, args: string[]) => new Promise<string>((done, failed) => { execFile(file, args, { encoding: 'utf8', windowsHide: true, timeout: 10_000 }, (e, out) => e ? failed(e) : done(out)); });
const quiet = (file: string, args: string[]) => execFileSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });

/**
 * Who this install belongs to: on Windows the machine's MachineGuid and the Windows user's SID, so a folder copied to
 * another PC or user is a new install (logRepository's `machine`). Elsewhere, the machine id and the user id. Empty if
 * neither can be read, which turns the copied-install check off rather than stopping the app.
 */
export function machineIdentity(platform = process.platform, run = quiet): string {
  try {
    if (platform === 'win32') {
      const guid = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(run('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid']))?.[1];
      const sid = /(S-1-[\d-]+)/.exec(run('whoami', ['/user', '/fo', 'csv', '/nh']))?.[1];
      return guid && sid ? `${guid}:${sid}` : '';
    }
    const id = fs.readFileSync('/etc/machine-id', 'utf8').trim();
    return id ? `${id}:${os.userInfo().uid}` : '';
  } catch { return ''; }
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
    if (value && platform === 'win32') { try { value = /OneDrive\.exe/i.test(run('tasklist', ['/fi', 'IMAGENAME eq OneDrive.exe', '/fo', 'csv', '/nh'])); } catch { value = true; } }
    last = { at: now(), value }; return value;
  };
}

/** LibreOffice: the copy shipped inside the app first, then an installed one; null when there is none. */
export function findSoffice(
  resources: string | undefined,
  platform = process.platform,
  exists: (path: string) => boolean = fs.existsSync,
): string | null {
  const exe = platform === 'win32' ? 'soffice.exe' : 'soffice';
  const candidates = [
    ...(resources ? [path.join(resources, 'libreoffice', 'program', exe)] : []),
    ...(platform === 'win32' ? ['C:\\Program Files\\LibreOffice\\program\\soffice.exe'] : ['/usr/bin/soffice', '/usr/local/bin/soffice', '/Applications/LibreOffice.app/Contents/MacOS/soffice']),
  ];
  return candidates.find((c) => exists(c)) ?? null;
}
