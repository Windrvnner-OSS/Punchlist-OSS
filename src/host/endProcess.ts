import { setTimeout as sleep } from 'node:timers/promises';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Ends a process the way systemd ends a service that outlasts its start time ("Terminating", then "Killing" after the
 * stop timeout) and `docker stop` does: SIGTERM, a wait of at most `waitMs`, then SIGKILL. A process already gone
 * returns at once.
 */
export async function endProcess(pid: number, waitMs: number): Promise<void> {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const until = Date.now() + waitMs;
  while (alive(pid) && Date.now() < until) await sleep(50);
  if (!alive(pid)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch { /* gone in between */ }
  while (alive(pid)) await sleep(50);
}
