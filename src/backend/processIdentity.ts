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

/** How a tool is run: it returns its output and throws what `execFileSync` throws (with `status` and `stderr`). */
type RunTool = (file: string, args: string[], options: { timeout: number }) => string;

const runTool: RunTool = (file, args, { timeout }) => execFileSync(file, args, {
  encoding: 'utf8', timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
});

/** `ps` prints nothing and exits 1 for a pid that does not exist; every other failure is a failure. */
const psFoundNoProcess = (error: { status?: number | null; stderr?: unknown }) =>
  error.status === 1 && String(error.stderr ?? '').trim() === '';

/** A tool's output, or null when it prints none (or `foundNoProcess` says its failure means no such process). */
function toolOutput(
  run: RunTool, command: { file: string; args: string[]; timeout: number },
  foundNoProcess: (error: { status?: number | null; stderr?: unknown }) => boolean = () => false,
): string | null {
  try {
    const text = run(command.file, command.args, { timeout: command.timeout }).trim();
    return text === '' ? null : text;
  } catch (error) {
    if (foundNoProcess(error as { status?: number | null; stderr?: unknown })) return null;
    throw error; // the tool failed or was cut off: the caller is told
  }
}

interface StartTimeTools {
  platform?: NodeJS.Platform;
  run?: RunTool;
}

/**
 * When the process with this pid started, as text that is the same for as long as that process lives and differs
 * for a later process given the same pid. Null when there is no such process. Linux reads `/proc` (systemd,
 * psutil); other Unix systems ask `ps` (psutil reads the kernel's `p_starttime`); Windows asks PowerShell for the
 * creation time `GetProcessTimes` gives (psutil). A lookup that cannot run or fails throws, so its reason is
 * never dropped.
 */
export function processStartTime(pid: number, { platform = process.platform, run = runTool }: StartTimeTools = {}) {
  if (platform === 'linux') return linuxStat(pid)?.start ?? null;
  if (platform === 'win32') {
    // No output and exit 0 mean no such process (error id NoProcessFoundForGivenId). Any other failure, such as
    // Access is denied, is rethrown by the script, so PowerShell exits 1 and `toolOutput` throws it.
    const get = `$p = Get-Process -Id ${pid} -ErrorAction Stop`;
    const missing = "$_.FullyQualifiedErrorId -like 'NoProcessFoundForGivenId*'";
    const find = `try { ${get} } catch { if (${missing}) { exit 0 } throw }`;
    const script = `$ErrorActionPreference = 'Stop'; ${find}; $p.StartTime.ToFileTimeUtc()`;
    const args = ['-NoProfile', '-NonInteractive', '-Command', script];
    return toolOutput(run, { file: 'powershell.exe', args, timeout: 10_000 });
  }
  return toolOutput(run, { file: 'ps', args: ['-o', 'lstart=', '-p', String(pid)], timeout: 5000 }, psFoundNoProcess);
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

/**
 * Whether the pid is a process that still holds what it opened: not gone, and not ended-but-uncollected (a zombie,
 * which systemd and psutil's `is_running` also count as ended). A process this user may not signal is running. A
 * Linux process state that cannot be read counts as running, the safe side for deleting what its owner holds. Only
 * Linux sees a zombie here.
 */
export function processRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
  return !isZombie(pid);
}

interface HoldSeams {
  startOf: (pid: number) => string | null;
  zombie: (pid: number) => boolean;
}

/**
 * Whether the process with this pid is still the one that started at `start`: a pid given to another process, and
 * a process that ended but is not yet collected by its parent (it holds nothing any more), are not.
 */
export function holdsProcess(
  pid: number, start: string | null, { startOf, zombie }: HoldSeams = { startOf: processStartTime, zombie: isZombie },
): boolean {
  return start !== null && startOf(pid) === start && !zombie(pid);
}
