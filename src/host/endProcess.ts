import { setTimeout as sleep } from 'node:timers/promises';
import { isZombie } from '../backend/processIdentity';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return !isZombie(pid);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Ends a process the way systemd ends a service that outlasts its start time ("Terminating", then "Killing" after the
 * stop timeout) and `docker stop` does: SIGTERM, a wait of at most `waitMs`, then SIGKILL. A process already gone
 * returns at once; `same` says the pid is still that process, checked before SIGTERM and again before SIGKILL. On
 * Windows SIGTERM already ends the process outright (Node docs), so no drain runs there.
 */
export async function endProcess(pid: number, waitMs: number, same: () => boolean = () => true): Promise<void> {
  if (!same()) return; // its pid already belongs to another process
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    // Only a process that is gone ends here; one this user may not signal is the caller's to hear about.
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    throw error;
  }
  const until = Date.now() + waitMs;
  while (alive(pid) && Date.now() < until) await sleep(50);
  if (!alive(pid) || !same()) return; // gone, or its pid now belongs to another process
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    throw error;
  }
  // A killed process normally vanishes at once; one the kernel cannot reap is not waited on forever.
  const killedBy = Date.now() + waitMs;
  while (alive(pid) && Date.now() < killedBy) await sleep(50);
  if (alive(pid)) throw new Error(`Process ${pid} was still running after SIGKILL and ${waitMs} ms`);
}
