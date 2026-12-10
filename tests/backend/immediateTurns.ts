import { setImmediate } from 'node:timers/promises';

export function observeImmediateTurns(target: number) {
  let count = 0;
  const done = (async () => {
    while (count < target) {
      await setImmediate();
      count++;
    }
  })();
  return { count: () => count, done };
}
