import { once } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { killTree } from '../src/backend/officeProcess';

export const childGroup = { detached: process.platform !== 'win32', windowsHide: true };

/** Start watching at spawn time. A closed process is not done until all of its output has arrived. */
export function childClosed(child: ChildProcess): Promise<[number | null, NodeJS.Signals | null]> {
  return once(child, 'close') as Promise<[number | null, NodeJS.Signals | null]>;
}

// Leave most of the outer proof's reporting margin intact even if the hard stop cannot be confirmed.
const closeGraceMs = 250;

function destroyChildPipes(child: ChildProcess) {
  for (const stream of child.stdio) stream?.destroy();
}

async function stopChild(child: ChildProcess, closed: Promise<unknown>, what: string): Promise<Error> {
  const message = `Timed out waiting for ${what}`;
  let timer: ReturnType<typeof setTimeout>;
  const unconfirmed = new Promise<Error>((resolve) => {
    timer = setTimeout(() => {
      destroyChildPipes(child);
      resolve(new Error(`${message}; a descendant may still hold the pipes`));
    }, closeGraceMs);
  });
  const stopped = (async () => {
    const cause = child.pid === undefined ? null : await killTree(child.pid);
    if (cause) {
      child.kill('SIGKILL');
      destroyChildPipes(child);
      return new Error(message, { cause });
    }
    await closed;
    return new Error(message);
  })();
  return Promise.race([stopped, unconfirmed]).finally(() => clearTimeout(timer));
}

/** A deadline is a hard stop, even if the launcher already exited and its descendants still hold the pipes. */
export function childDeadline<T>(child: ChildProcess, closed: Promise<T>, what: string, timeout: number): Promise<T> {
  let stop: Promise<Error> | undefined;
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      stop = stopChild(child, closed, what);
      void stop.then(reject, reject);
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
