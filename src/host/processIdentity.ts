import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { noted } from '../ports/errorNotes';

/** The state letter and start time (clock ticks since boot) of a `/proc/<pid>/stat` line. */
export function parseProcStat(text: string): { state: string; start: string | null } {
  // The command name is in parentheses and may hold any text, so the fields are counted after the last `)`, as
  // systemd's `pid_get_start_time` and psutil do.
  const fields = text.slice(text.lastIndexOf(')') + 1).trim().split(/\s+/);
  return { state: fields[0] ?? '', start: fields[19] ?? null }; // field 22 of the line is `starttime`
}

/** The parsed `/proc/<pid>/stat`, or null when there is no such process. */
function linuxStat(pid: number): ReturnType<typeof parseProcStat> | null {
  try {
    return parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** A tool's output, or null when it exits with a failure status because there is no such process. */
function toolOutput(file: string, args: string[], timeout: number): string | null {
  try {
    const text = execFileSync(file, args, {
      encoding: 'utf8', timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return text.trim() === '' ? null : text.trim();
  } catch (error) {
    const { status } = error as { status?: number | null };
    if (typeof status === 'number') return null; // the tool ran and found no such process
    throw error; // it could not run or was cut off: the caller is told
  }
}

/**
 * When the process with this pid started, as text that is the same for as long as that process lives and differs
 * for a later process given the same pid. Null when there is no such process. Linux reads `/proc` (systemd,
 * psutil); other Unix systems ask `ps` (psutil reads the kernel's `p_starttime`); Windows asks PowerShell for the
 * creation time `GetProcessTimes` gives (psutil). A lookup that cannot run throws, so its reason is never dropped.
 */
export function processStartTime(pid: number): string | null {
  if (process.platform === 'linux') return linuxStat(pid)?.start ?? null;
  if (process.platform === 'win32') {
    const command = `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`;
    return toolOutput('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], 10_000);
  }
  return toolOutput('ps', ['-o', 'lstart=', '-p', String(pid)], 5000);
}

/** Whether the process has ended but is not yet collected by its parent (Linux), so it holds nothing any more. */
export function isZombie(pid: number): boolean {
  try {
    return process.platform === 'linux' && linuxStat(pid)?.state === 'Z';
  } catch (error) {
    noted(error, 'a process whose state cannot be read');
    return false;
  }
}
