/**
 * The settings folders LibreOffice runs in. A folder is named for the process that owns it,
 * `<profile>-<pid>-<slot>`, so no lock file is needed and two processes never share one. A folder whose owner has ended
 * is removed, after any LibreOffice still running with it is ended (its command line carries the folder's address),
 * because a running LibreOffice would hand the next run's job to it and share its settings. A process keeps its own
 * folders for its lifetime, since LibreOffice takes a few seconds to set one up. Like unoserver and JODConverter, which
 * give each LibreOffice instance a profile of its own and remove it when the instance is gone.
 * Decision: a settings folder belongs to the process named in its folder name; an ended owner's is removed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { control } from '../control';
import { chained, isKind } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { atOrInside, cleanupPaths, overlapsCleanup } from './cleanupPaths';
import { processRunning } from './processIdentity';

/** the folders this process's runs hold right now */
const holding = new Set<string>();

/**
 * the folders this process made. A folder with this process's number that it did not make belongs to an earlier
 * process that had the same number (numbers are reused, a container's host may always be 1), so it is an ended owner's.
 */
const made = new Set<string>();

/** how long between looks at whether the ended processes are gone */
const LOOK_EVERY_MS = 50;

/**
 * The processes whose command line has `-env:UserInstallation=<url>` as an argument (the wrapper and `soffice.bin`
 * both do). Linux only: on Windows the program ends with the host (libuv's job object and LibreOffice's own parent
 * monitor, see ownedCommand.ts), so nothing is left to find. A zombie has no command line, so it is not found.
 */
export function processesUsing(url: string): number[] {
  if (process.platform !== 'linux') return [];
  const wanted = `-env:UserInstallation=${url}`;
  const found: number[] = [];
  for (const name of fs.readdirSync('/proc').filter((entry) => /^\d+$/.test(entry))) {
    try {
      const arguments_ = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0');
      if (arguments_.includes(wanted) && Number(name) !== process.pid) found.push(Number(name));
    } catch (error) {
      // a process that ended while being read is gone; anything else (a /proc that cannot be read) is not "unused"
      if (!isKind(error, 'ENOENT', 'ESRCH')) throw error;
    }
  }
  return found;
}

const killProcess = (pid: number) => {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if (!isKind(error, 'ESRCH')) throw error;
  }
};

export interface EndOptions {
  /** how a process is ended */
  kill?: (pid: number, folder: string) => void;
  /** how long to wait for them all; a process that is still there after it is an error */
  waitMs?: number;
}

/**
 * Ends every process still running with `folder` and waits until none is. The wait is as long as a conversion may
 * take (`timings.convertWait`), and it does not hold up the host's other work.
 */
export async function endLeftovers(folder: string, options: EndOptions = {}): Promise<void> {
  const { kill = killProcess, waitMs = control.timings.convertWait } = options;
  const url = pathToFileURL(folder).href;
  const deadline = Date.now() + waitMs;
  for (let left = processesUsing(url); left.length; left = processesUsing(url)) {
    if (Date.now() > deadline) {
      throw new Error(`LibreOffice process ${left.join(', ')} did not end (-env:UserInstallation=${url})`);
    }
    for (const pid of left) kill(pid, folder);
    await sleep(LOOK_EVERY_MS);
  }
}

interface Owned { folder: string; pid: number; slot: number }

/** the folders beside `profile` named `<profile>-<pid>-<slot>` */
function ownedFolders(profile: string): Owned[] {
  const parent = path.dirname(profile);
  const prefix = `${path.basename(profile)}-`;
  let names: string[] = [];
  try {
    names = fs.readdirSync(parent);
  } catch (error) {
    if (isKind(error, 'ENOENT')) return [];
    throw chained('Listing the settings folders', error);
  }
  return names.flatMap((name) => {
    const match = name.startsWith(prefix) ? /^(\d+)-(\d+)$/.exec(name.slice(prefix.length)) : null;
    return match ? [{ folder: path.join(parent, name), pid: Number(match[1]), slot: Number(match[2]) }] : [];
  });
}

const slotFolder = (profile: string, slot: number) => `${profile}-${process.pid}-${slot}`;

/** the lowest slot of this process with no folder yet */
function freeSlot(all: Owned[]): number {
  const taken = new Set(all.filter((entry) => entry.pid === process.pid).map((entry) => entry.slot));
  let slot = 1;
  while (taken.has(slot)) slot++;
  return slot;
}

/**
 * Removes a folder of an ended process, once every LibreOffice process still running with it has ended. The folder is
 * claimed (`holding`) before anything is awaited, so no other call can take it while its leftovers are being ended: a
 * process started in it by another call would otherwise be ended too (Decision: Child processes are owned, #2047).
 */
async function removeEnded(
  dead: Owned, protectedPaths: readonly string[], sharedPath: string | undefined, options: EndOptions,
): Promise<void> {
  if (overlapsCleanup(dead.folder, protectedPaths)) return;
  holding.add(dead.folder);
  try {
    try {
      await endLeftovers(dead.folder, options);
    } catch (error) {
      noted(error, 'stopping LibreOffice left by an ended process');
      return;
    }
    // a few tries: on Windows a virus scanner or indexer may hold a file for a moment
    const current = sharedPath === undefined ? [] : cleanupPaths(sharedPath);
    if (overlapsCleanup(dead.folder, [...protectedPaths, ...current])) return;
    try {
      fs.rmSync(dead.folder, { recursive: true, force: true, maxRetries: 5, retryDelay: LOOK_EVERY_MS });
    } catch (error) {
      noted(error, 'removing a settings folder of an ended process');
    }
  } finally {
    holding.delete(dead.folder);
  }
}

/** #2156: A reused profile can have a user directory that points outside the slot. */
function profileOverlaps(folder: string, protectedPaths: readonly string[]): boolean {
  return overlapsCleanup(folder, protectedPaths) || overlapsCleanup(path.join(folder, 'user'), protectedPaths);
}

export function privateProfilePath(at: string, sharedPath: string | undefined): string {
  if (sharedPath !== undefined && overlapsCleanup(at, cleanupPaths(sharedPath))) {
    throw new Error(`The settings path overlaps the Punchlist folder: ${at}`);
  }
  return at;
}

/**
 * A settings folder for one run of LibreOffice that no other run is using, so two runs at once (another converter, or
 * another copy of the app on the same folder) never read each other's job or overwrite each other's settings. It is an
 * idle folder of this process, else a new one. Folders of ended processes are removed on the way.
 */
export async function holdFolder(
  profile: string, sharedPath?: string, options: EndOptions = {},
): Promise<{ folder: string; free: () => void }> {
  const parent = path.dirname(profile);
  const protectedPaths = sharedPath === undefined ? [] : cleanupPaths(sharedPath);
  if (protectedPaths.length && cleanupPaths(parent).some((at) => protectedPaths.some((root) => atOrInside(at, root)))) {
    throw new Error(`The settings folder cannot be made inside the Punchlist folder: ${parent}`);
  }
  fs.mkdirSync(parent, { recursive: true });
  const ended = (entry: Owned) => entry.pid === process.pid ? !made.has(entry.folder) : !processRunning(entry.pid);
  for (const dead of ownedFolders(profile)) {
    // looked at again for each folder: another call may have claimed it, or taken it, during an earlier wait
    if (ended(dead) && !holding.has(dead.folder)) await removeEnded(dead, protectedPaths, sharedPath, options);
  }
  // looked at again after the waits, with nothing awaited from here to `holding.add`: two runs never get one folder
  const all = ownedFolders(profile);
  // only a folder this process made can be idle: one it did not make, whose removal failed, is an earlier process's
  const idle = all.filter(({ folder }) =>
    made.has(folder) && !holding.has(folder) && !profileOverlaps(folder, protectedPaths))
    .sort((a, b) => a.slot - b.slot)[0];
  const folder = idle?.folder ?? slotFolder(profile, freeSlot(all));
  if (profileOverlaps(folder, protectedPaths)) {
    throw new Error(`The settings folder overlaps the Punchlist folder: ${folder}`);
  }
  fs.mkdirSync(folder, { recursive: true });
  made.add(folder);
  holding.add(folder);
  return { folder, free: () => { holding.delete(folder); } };
}

/** removes the copies of documents left in a settings folder's `user`; one that cannot be removed stays */
export function sweepCopies(dir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) { noted(error, 'listing the settings folder'); return; }
  for (const entry of entries) {
    if (!entry.isFile() || !/^punchlist-in(?:-\d+)?(?:\.[a-z0-9]{1,8})?$/.test(entry.name)) continue;
    try {
      fs.rmSync(path.join(dir, entry.name), { force: true });
    } catch (error) { noted(error, 'removing a copied file'); /* still held */ }
  }
}
