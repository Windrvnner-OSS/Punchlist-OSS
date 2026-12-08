/**
 * Runs the jobs for one key one at a time, in the order they were asked for; jobs for other keys run alongside (#2009).
 * A job that throws or rejects does not hold up the next one, and a key with nothing queued holds no memory.
 */
export function serialPerKey(): <R>(key: string, go: () => Promise<R>) => Promise<R> {
  const tails = new Map<string, Promise<void>>();
  return <R>(key: string, go: () => Promise<R>): Promise<R> => {
    const run = (tails.get(key) ?? Promise.resolve()).then(go);
    const tail = run.then(() => undefined, () => undefined);
    tails.set(key, tail);
    void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    return run;
  };
}

/**
 * Wraps a job so that at most one run per key waits in the queue at a time: a run asked for while one is queued or
 * running is skipped (#2009).
 */
export function onePerKey(
  queue: ReturnType<typeof serialPerKey>,
  job: (key: string) => Promise<void>,
): (key: string) => Promise<void> {
  const waiting = new Set<string>();
  return (key) => {
    if (waiting.has(key)) return Promise.resolve();
    waiting.add(key);
    return queue(key, () => job(key)).finally(() => waiting.delete(key));
  };
}
