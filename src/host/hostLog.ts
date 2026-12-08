/**
 * What the host keeps of its own life (the host process lifecycle). Two parts:
 * - Events and errors, in numbered `host.<n>.jsonl` files in this PC's local folder, kept and trimmed like the
 *   failure log (`numberedLog.ts`): newest last, the oldest dropped at `debug.hostLogBytes`.
 * - Start files `host-start.<id>.log`, one per start, which the host's output goes to from its first instruction, so
 *   what a start prints before any of the host's code runs is kept too (the Node `detached` example).
 */
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { causeOf } from '../backend/aiFailure';
import { framedLine, numberedLog, type NumberedFolder } from '../backend/numberedLog';

interface EventLogOptions {
  folder: NumberedFolder;
  cap: () => number;
  /** Where a line goes when the log cannot take it: the start file, in the host. */
  stderr: (text: string) => void;
  now: () => string;
}

export interface HostEventLog {
  event(name: string, detail?: Record<string, unknown>): void;
  /** The host holds the endpoint: events held so far are written, and later ones are written at once. */
  own(): void;
}

/**
 * The host's events. Until `own()`, they wait in memory (and go to `stderr`, the start file), so a host that loses the
 * endpoint race never writes to the files the winner is adding to (`numberedLog.ts` expects one adding host at a time). A log that cannot be written
 * never throws: the line goes to `stderr` with the reason.
 */
export function hostEventLog({ folder, cap, stderr, now }: EventLogOptions): HostEventLog {
  const files = numberedLog(folder, 'host', cap);
  const waiting: string[] = [];
  let owned = false;
  function write(line: string) {
    try {
      files.append(framedLine(line));
    } catch (error) {
      stderr(`${line}\nThe host log could not be written: ${causeOf(error)}\n`);
    }
  }
  return {
    event(name, detail = {}) {
      const line = JSON.stringify({ at: now(), event: name, ...detail });
      if (owned) {
        write(line);
        return;
      }
      // Before the endpoint is owned the line also goes to the start file, as the host may end before it is written.
      waiting.push(line);
      stderr(`${line}\n`);
    },
    own() {
      owned = true;
      for (const line of waiting.splice(0)) write(line);
    },
  };
}

const START_PREFIX = 'host-start.';
const START_SUFFIX = '.log';

/** A new start file in `folder`, open for append: its descriptor is the host's stdout and stderr. */
export function openStartFile(folder: string): { file: string; fd: number } {
  const file = path.join(folder, `${START_PREFIX}${randomUUID()}${START_SUFFIX}`);
  return { file, fd: openSync(file, 'ax') };
}

/** The whole text of a start file, empty when it is gone. */
export function startFileText(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** The pid the host's first line records, or null when the file holds none. */
function recordedPid(file: string): number | null {
  const [first = ''] = startFileText(file).split('\n');
  try {
    const pid = (JSON.parse(first) as { pid?: unknown }).pid;
    return typeof pid === 'number' ? pid : null;
  } catch {
    return null;
  }
}

interface PruneOptions {
  folder: string;
  cap: number;
  alive: (pid: number) => boolean;
  /** The launcher's own new file, which is never deleted. */
  own: string;
}

/**
 * Deletes start files of hosts that are gone: the empty ones, then the oldest of the rest while the files together pass
 * `cap` (Decision: drop the oldest). A file whose host is alive is never deleted, and neither is the launcher's own.
 */
export function pruneStartFiles({ folder, cap, alive, own }: PruneOptions): void {
  const files = readdirSync(folder)
    .filter((name) => name.startsWith(START_PREFIX) && name.endsWith(START_SUFFIX))
    .map((name) => path.join(folder, name))
    .filter((file) => file !== own)
    .map((file) => ({ file, size: statSync(file).size, at: statSync(file).mtimeMs, pid: recordedPid(file) }))
    .sort((first, second) => first.at - second.at);
  const gone = files.filter(({ pid }) => pid === null || !alive(pid));
  for (const { file } of gone.filter(({ size }) => size === 0)) remove(file);
  let kept = files.filter((entry) => entry.pid !== null && alive(entry.pid)).reduce((sum, { size }) => sum + size, 0);
  kept += statSync(own).size;
  const older = gone.filter(({ size }) => size > 0);
  const total = () => older.reduce((sum, { size }) => sum + size, 0) + kept;
  while (older.length > 0 && total() > cap) {
    const { file } = older.shift() as (typeof older)[number];
    remove(file);
  }
}

/** A file that cannot be deleted now is deleted by a later launch. */
function remove(file: string): void {
  try {
    rmSync(file);
  } catch { /* a later launch prunes it */ }
}

/** Close the launcher's copy of a start file's descriptor once the host has its own. */
export function closeStartFile(fd: number): void {
  try {
    closeSync(fd);
  } catch { /* already closed */ }
}

/** A start file the launcher opened for a host it is about to fork. */
export interface StartFile {
  file: string;
  fd: number;
  /** The folder the host log's numbered files are in. */
  folder: string;
}

/** Make the local folder, delete the start files of hosts that are gone, and open this start's file. */
export function beginStartFile(folder: string, cap: number): StartFile {
  mkdirSync(folder, { recursive: true });
  const opened = openStartFile(folder);
  pruneStartFiles({
    folder, cap, own: opened.file,
    alive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
  });
  return { ...opened, folder };
}

/** A start failure's message, with what the host printed and where its events are kept (nothing is dropped). */
export function startFailureText(started: StartFile, message: string): string {
  const printed = startFileText(started.file).trim();
  const shown = printed === '' ? '' : `\nThe host printed (${started.file}):\n${printed}`;
  return `${message}${shown}\nThe host's events are in ${started.folder}, in the files host.<n>.jsonl.`;
}
