// A zombie on demand: a process that has ended and that its parent (this one) has not yet collected.
import { forwardOwnedSpawn, signalOwnedChild } from '../processChild';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';

const stateOf = (pid: number) => readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0];

/**
 * Starts a process and kills it. The wait for it to become a zombie never yields to the event loop, because libuv
 * collects a child only while the loop runs. `reap` collects it, so nothing is left behind. Linux only.
 */
export async function makeZombie(): Promise<{ pid: number; reap: () => Promise<void> }> {
  const child = forwardOwnedSpawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });
  await once(child, 'spawn');
  const pid = child.pid as number;
  const exited = once(child, 'exit');
  signalOwnedChild(child, 'SIGKILL');
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (const end = Date.now() + 10_000; stateOf(pid) !== 'Z'; Atomics.wait(sleeper, 0, 0, 5)) {
    if (Date.now() > end) throw new Error(`process ${pid} did not become a zombie`);
  }
  return { pid, reap: async () => void (await exited) };
}
