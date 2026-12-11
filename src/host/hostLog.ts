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
import { chained, expected, isKind } from '../domain/errors';
import { errorText } from '../domain/result';
import type { FolderReply } from './hostPlace';
import { noted } from '../ports/errorNotes';
import { processRunning, processStartTime } from '../backend/processIdentity';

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

/** Record the switch outcome even if its caller disconnected before the reply. */
export function reportFolderSwitch(
  log: HostEventLog, { switchResult, skippedFolder }: Pick<FolderReply<unknown>, 'switchResult' | 'skippedFolder'>,
): void {
  if (skippedFolder !== undefined) log.event('folderSwitchRequesterLeft', { folder: skippedFolder });
  else if (switchResult?.ok) log.event('folderSwitched');
  else if (switchResult) log.event('folderSwitchFailed', { error: switchResult.error });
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
    if (isKind(error, 'ENOENT')) {
      expected(error, 'ENOENT');
      return '';
    }
    return `(could not read ${file}: ${errorText(error)})`;
  }
}

/** The pid the host's first line records, null when the file holds none, undefined when it cannot be read. */
function recordedPid(file: string): number | null | undefined {
  const chunk = firstChunk(file);
  if (chunk === undefined) return undefined;
  const [first = ''] = chunk.split('\n');
  try {
    const pid = (JSON.parse(first) as { pid?: unknown }).pid;
    return typeof pid === 'number' ? pid : null;
  } catch (error) {
    noted(error, 'a host log whose first line is not a pid');
    return null;
  }
}

/** The start of a log file (its first line is the host's pid); undefined when the file cannot be read. */
function firstChunk(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(512);
    return buffer.toString('utf8', 0, readSync(fd, buffer, 0, buffer.length, 0));
  } catch (error) {
    noted(error, 'a host log that cannot be read, so its host is unknown and its file is kept');
    return undefined;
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
  // A file that cannot be read says nothing about its host, so it is never counted as a dead host's.
  const hostGone = ({ pid, at }: (typeof files)[number]) => {
    if (pid === undefined) return false;
    return pid === null ? Date.now() - at > startingMs : !alive(pid);
  };
  const gone = files.filter(hostGone);
  for (const { file } of gone.filter(({ size }) => size === 0)) remove(file);
  const older = gone.filter(({ size }) => size > 0);
  const total = () => older.reduce((sum, { size }) => sum + size, 0);
  while (older.length > 0 && total() > cap) remove((older.shift() as (typeof older)[number]).file);
}

/** A log file's size, time and recorded pid; nothing when another launcher deleted it meanwhile. */
function describe(file: string) {
  try {
    const { size, mtimeMs } = statSync(file);
    return [{ file, size, at: mtimeMs, pid: recordedPid(file) }];
  } catch (error) {
    noted(error, 'a host log that is gone before it is listed');
    return [];
  }
}

/** A file that cannot be deleted now is deleted by a later launch. */
function remove(file: string): void {
  try {
    rmSync(file);
  } catch (error) {
    noted(error, 'a host log that cannot be deleted now; a later launch prunes it');
  }
}

/** Make the local folder, delete the log files of hosts that are gone, and open this start's file. */
export function beginHostLog(folder: string, cap: number, startingMs: number): HostLogFile {
  mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${LOG_PREFIX}${randomUUID()}${LOG_SUFFIX}`);
  const fd = openSync(file, 'ax');
  try {
    pruneHostLogs({ folder, cap, alive: processRunning, startingMs, own: file });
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
  } catch (error) {
    noted(error, 'a host log that is already closed');
  }
}

/** A start failure's message, with what the host wrote and where its log is (nothing is dropped). */
export function startFailureText(started: HostLogFile, message: string): string {
  const written = hostLogText(started.file).trim();
  const shown = written === '' ? '' : `\nThe host wrote (${started.file}):\n${written}`;
  return `${message}${shown}\nThe host's log files are in ${started.folder}, as host.<id>.log.`;
}

const STARTING_PREFIX = 'host.starting.';
const startingFile = (folder: string, pid: number) => path.join(folder, `${STARTING_PREFIX}${pid}.json`);

/**
 * The host owns its endpoint and is not yet ready: its own file `host.starting.<pid>.json`, removed when it is ready.
 * One file per host, so no host ever overwrites or removes another's mark.
 */
export function markStarting(
  folder: string, now: Date, pid = process.pid, start?: string | null,
): void {
  mkdirSync(folder, { recursive: true });
  let startError: string | undefined;
  try {
    start ??= processStartTime(pid);
  } catch (error) {
    startError = errorText(error); // kept in the mark: this host cannot be ended by a later launcher
  }
  const mark = { pid, at: now.toISOString(), start: start ?? null, startError };
  writeFileSync(startingFile(folder, pid), JSON.stringify(mark));
}

export function clearStarting(folder: string, pid: number): void {
  remove(startingFile(folder, pid));
}

interface StartMark {
  pid: number;
  at: number;
  /** The start time the host recorded for itself (`processStartTime`), null when it could not tell. */
  start: string | null;
}

/** Read all live start marks before acting on the observations. A mark may vanish when its host becomes ready. */
function liveMarks(folder: string, alive: (pid: number) => boolean): StartMark[] {
  let names: string[];
  try {
    names = readdirSync(folder).filter((name) => name.startsWith(STARTING_PREFIX) && name.endsWith('.json'));
  } catch (error) {
    if (isKind(error, 'ENOENT')) return [];
    throw chained(`Listing host start marks in ${folder}`, error);
  }
  const gone: string[] = [];
  const marks = names.flatMap((name) => {
    const pid = Number(name.slice(STARTING_PREFIX.length, -'.json'.length));
    if (!Number.isInteger(pid)) return [];
    const file = path.join(folder, name);
    if (!alive(pid)) {
      gone.push(file);
      return [];
    }
    try {
      const marked = JSON.parse(readFileSync(file, 'utf8')) as { at?: string; start?: string | null };
      return [{ pid, at: Date.parse(marked.at ?? ''), start: marked.start ?? null }];
    } catch (error) {
      if (isKind(error, 'ENOENT')) return [];
      throw chained(`Reading host start mark ${file}`, error);
    }
  });
  for (const file of gone) remove(file);
  return marks;
}

/**
 * The pid of a host whose start has outlasted `maxAgeMs` without becoming ready, or null. Only a start that never
 * reached ready leaves its file, so a ready host that is slow to answer is never named here. The pid must still
 * have the start time the host recorded: a pid given to another process since is not the host (the check systemd
 * and psutil make before trusting a pid), and its mark is dropped. An unknown start time never names a host.
 */
export function wedgedStart(
  folder: string, now: Date, maxAgeMs: number, alive: (pid: number) => boolean = processRunning,
  startOf: (pid: number) => string | null = processStartTime,
): { pid: number; start: string } | null {
  let marks: StartMark[];
  try {
    marks = liveMarks(folder, alive);
  } catch (error) {
    noted(error, 'deferring stale host recovery because the start marks could not be read');
    return null;
  }
  const old = marks.filter(({ at }) => Number.isFinite(at) && now.getTime() - at > maxAgeMs);
  for (const { pid, start } of old) {
    const current = startOf(pid);
    if (current !== null && start !== null && current === start) return { pid, start };
    if (current !== null && start !== null) clearStarting(folder, pid); // another process now has this pid
  }
  return null;
}
