import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/**
 * Linux: the `starttime` field of `/proc/<pid>/stat`, read as systemd's `pid_get_start_time` and psutil do (the
 * command name is in parentheses and may hold any text, so the fields are counted after the last `)`).
 */
function linuxStartTime(pid: number): string | null {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
  return fields[19] ?? null; // field 22 of the line; the state is the first field after the name
}

/** macOS and other Unix systems: `ps` prints the process's start time (psutil reads the kernel's `p_starttime`). */
function psStartTime(pid: number): string | null {
  const text = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 }).trim();
  return text === '' ? null : text;
}

/** Windows: the creation time `GetProcessTimes` reports, as psutil reads it, through PowerShell. */
function windowsStartTime(pid: number): string | null {
  const command = `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`;
  const text = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8', timeout: 10_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  return text === '' ? null : text;
}

/**
 * When the process with this pid started, as text that is the same for as long as that process lives and differs
 * for a later process that is given the same pid. Null when there is no such process or the system will not say;
 * a caller that needs to be sure of a process's identity treats null as "not known to be it".
 */
export function processStartTime(pid: number): string | null {
  try {
    if (process.platform === 'linux') return linuxStartTime(pid);
    return process.platform === 'win32' ? windowsStartTime(pid) : psStartTime(pid);
  } catch {
    return null;
  }
}
