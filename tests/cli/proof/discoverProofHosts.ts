import path from 'node:path';
import { proofHostStart, runChild, stopDetachedProofHost } from '../../processChild';

type ProcessCommand = { pid: number; command: string };

function processListCommand() {
  if (process.platform !== 'win32') return { file: 'ps', args: ['-axww', '-o', 'pid=,args='] };
  // The same process row supplies the PID and command on either platform.
  const script = "$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | " +
    'ForEach-Object { [string]$_.ProcessId + " " + $_.CommandLine }';
  return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', script] };
}

function fromProfile(command: string, folder: string) {
  // A launcher or discovery tool that merely mentions the folder is not a host.
  const profile = /[\\/]host\.mjs"?\s+"?(.+)/.exec(command)?.[1];
  if (!profile?.startsWith(folder)) return false;
  const boundary = profile[folder.length];
  return boundary === undefined || boundary === path.sep || boundary === '"' || boundary === ' ';
}

async function candidates(folder: string): Promise<ProcessCommand[]> {
  const name = `discovering hosts under ${folder}`;
  const { code, signal, stdout, stderr } = await runChild({ name, ...processListCommand() });
  if (code !== 0) throw new Error(`${name} exited with ${code ?? signal}: ${stderr}`);
  return stdout.split(/\r?\n/).flatMap((line) => {
    const row = /^\s*(\d+)\s+(.+)$/.exec(line);
    return row && fromProfile(row[2], folder) ? [{ pid: Number(row[1]), command: row[2] }] : [];
  });
}

/** The CLI intentionally leaves its host running. Verify the profile and start identity before stopping it. */
export async function stopHostsUnder(folder: string) {
  const profile = path.resolve(folder);
  const first = await candidates(profile);
  const name = `the proof host under ${profile}`;
  if (!first.length) return;
  const identified = await Promise.all(first.map(async (candidate) => ({
    ...candidate,
    start: await proofHostStart(candidate.pid, name),
  })));
  // Confirm the same profile after reading the identity, then the stop owner checks identity before every signal.
  const verified = new Map((await candidates(profile)).map(({ pid, command }) => [pid, command]));
  await Promise.all(identified.flatMap(({ pid, command, start }) =>
    start && command === verified.get(pid) ? [stopDetachedProofHost({ pid, start }, name)] : []));
}
