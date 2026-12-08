/**
 * What the host keeps of its own life (the host process lifecycle): one log file per host start, `host.<id>.log` in
 * this PC's local folder, which is the host's stdout and stderr from its first instruction. The host writes its
 * lifecycle events and errors to it as JSON lines, and the launcher quotes it when a start fails. As with Gradle's
 * `daemon-<pid>.out.log`, each host has a file of its own, so no two processes write one file.
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { errorChainText } from '../domain/result';

interface EventLogOptions {
  /** The host's standard error, which is its log file. */
  stderr: (text: string) => void;
  now: () => string;
}

export interface HostEventLog {
  event(name: string, detail?: Record<string, unknown>): void;
}

/** The host's events as JSON lines (`at`, `event`, then the detail). */
export function hostEventLog({ stderr, now }: EventLogOptions): HostEventLog {
  return {
    event(name, detail = {}) {
      stderr(`${JSON.stringify({ at: now(), event: name, ...detail })}\n`);
    },
  };
}

const LOG_PREFIX = 'host.';
const LOG_SUFFIX = '.log';

/** A host log file in `folder`, open for append: its descriptor is the host's stdout and stderr. */
export interface HostLogFile {
  file: string;
  fd: number;
  /** The folder the host's log files are in. */
  folder: string;
}

/** The whole text of a host log file: empty when it is gone, and the reason when it cannot be read. */
export function hostLogText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return code === 'ENOENT' ? '' : `(could not read ${file}: ${errorChainText(error)})`;
  }
}

/** The pid the host's first line records, or null when the file holds none. */
function recordedPid(file: string): number | null {
  const [first = ''] = firstChunk(file).split('\n');
  try {
    const pid = (JSON.parse(first) as { pid?: unknown }).pid;
    return typeof pid === 'number' ? pid : null;
  } catch {
    return null;
  }
}

/** The start of a log file: its first line is the host's pid, so the rest is never read here. */
function firstChunk(file: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(512);
    return buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, 0));
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeHostLog(fd);
  }
}

interface PruneOptions {
  folder: string;
  cap: number;
  alive: (pid: number) => boolean;
  /** How long a new file may lack its host's first line before it counts as a dead host's. */
  startingMs: number;
  /** The launcher's own new file, which is never deleted. */
  own: string;
}

/**
 * Deletes the log files of hosts that are gone: the empty ones, then the oldest of the rest while the files together
 * pass `cap` (Decision: drop the oldest). A file whose host is alive is never deleted, and neither is the launcher's
 * own, as the Turborepo connector never removes the pid file of a live owner.
 */
export function pruneHostLogs({ folder, cap, alive, startingMs, own }: PruneOptions): void {
  const files = readdirSync(folder)
    .filter((name) => name.startsWith(LOG_PREFIX) && name.endsWith(LOG_SUFFIX))
    .map((name) => path.join(folder, name))
    .filter((file) => file !== own)
    .flatMap((file) => describe(file))
    .sort((first, second) => first.at - second.at);
  // A file with no pid yet may belong to a host another launcher is starting: it is only a dead host's once it is old.
  const hostGone = ({ pid, at }: (typeof files)[number]) => pid === null ? Date.now() - at > startingMs : !alive(pid);
  const gone = files.filter(hostGone);
  for (const { file } of gone.filter(({ size }) => size === 0)) remove(file);
  const live = files.filter((entry) => !hostGone(entry));
  const kept = live.reduce((sum, { size }) => sum + size, 0) + statSync(own).size;
  const older = gone.filter(({ size }) => size > 0);
  const total = () => older.reduce((sum, { size }) => sum + size, 0) + kept;
  while (older.length > 0 && total() > cap) remove((older.shift() as (typeof older)[number]).file);
}

/** A log file's size, time and recorded pid; nothing when another launcher deleted it meanwhile. */
function describe(file: string) {
  try {
    const { size, mtimeMs } = statSync(file);
    return [{ file, size, at: mtimeMs, pid: recordedPid(file) }];
  } catch {
    return [];
  }
}

/** A file that cannot be deleted now is deleted by a later launch. */
function remove(file: string): void {
  try {
    rmSync(file);
  } catch { /* a later launch prunes it */ }
}

/** Whether a process is alive; a process this one may not signal is alive too. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Make the local folder, delete the log files of hosts that are gone, and open this start's file. */
export function beginHostLog(folder: string, cap: number, startingMs: number): HostLogFile {
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${LOG_PREFIX}${randomUUID()}${LOG_SUFFIX}`);
  const fd = openSync(file, 'ax');
  try {
    pruneHostLogs({ folder, cap, alive: processAlive, startingMs, own: file });
  } catch (error) {
    closeHostLog(fd);
    throw error;
  }
  return { file, fd, folder };
}

/** Close the launcher's copy of the log's descriptor once the host has its own. */
export function closeHostLog(fd: number): void {
  try {
    closeSync(fd);
  } catch { /* already closed */ }
}

/** A start failure's message, with what the host wrote and where its log is (nothing is dropped). */
export function startFailureText(started: HostLogFile, message: string): string {
  const written = hostLogText(started.file).trim();
  const shown = written === '' ? '' : `\nThe host wrote (${started.file}):\n${written}`;
  return `${message}${shown}\nThe host's log files are in ${started.folder}, as host.<id>.log.`;
}

const STARTING_FILE = 'host.starting.json';

/** The host is starting and not yet ready: written before it owns its endpoint, removed when it is ready. */
export function markStarting(folder: string, now: Date): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, STARTING_FILE), JSON.stringify({ pid: process.pid, at: now.toISOString() }));
}

/** Remove the mark, but only the one `pid` wrote: a replacement host may already have written its own. */
export function clearStarting(folder: string, pid: number): void {
  const file = path.join(folder, STARTING_FILE);
  try {
    if ((JSON.parse(readFileSync(file, 'utf8')) as { pid?: number }).pid !== pid) return;
  } catch {
    return;
  }
  remove(file);
}

/**
 * The pid of a host whose start has outlasted `maxAgeMs` without becoming ready, or null. Only a start that never
 * reached ready leaves the file, so a ready host that is slow to answer is never named here.
 */
export function wedgedStart(
  folder: string, now: Date, maxAgeMs: number, alive: (pid: number) => boolean = processAlive,
): number | null {
  try {
    const marker = JSON.parse(readFileSync(path.join(folder, STARTING_FILE), 'utf8')) as { pid?: number; at?: string };
    const age = now.getTime() - Date.parse(marker.at ?? '');
    const old = Number.isFinite(age) && age > maxAgeMs;
    return old && typeof marker.pid === 'number' && alive(marker.pid) ? marker.pid : null;
  } catch {
    return null;
  }
}
