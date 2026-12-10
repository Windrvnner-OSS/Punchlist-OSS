import { once } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { killTree } from '../src/backend/officeProcess';

export const childGroup = { detached: process.platform !== 'win32', windowsHide: true };

/** Start watching at spawn time. A closed process is not done until all of its output has arrived. */
export function childClosed(child: ChildProcess): Promise<[number | null, NodeJS.Signals | null]> {
  return once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>;
}

/** A deadline is a hard stop, even if the launcher already exited and its descendants still hold the pipes. */
export function childDeadline<T>(child: ChildProcess, closed: Promise<T>, what: string, timeout: number): Promise<T> {
  let stop: Promise<Error> | undefined;
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const pid = child.pid;
      stop = (pid === undefined ? Promise.resolve(null) : killTree(pid)).then((cause) => {
        if (cause) {
          child.kill('SIGKILL');
          child.stdout?.destroy();
          child.stderr?.destroy();
        }
        return new Error(`Timed out waiting for ${what}`, cause ? { cause } : undefined);
      });
      void stop.then(async (error) => {
        if (!error.cause) await closed;
        reject(error);
      }, reject).catch(reject);
    }, timeout);
  });
  return Promise.race([
    closed.then(async (result) => {
      if (stop) throw await stop;
      return result;
    }),
    expired,
  ]).finally(() => clearTimeout(timer));
}
