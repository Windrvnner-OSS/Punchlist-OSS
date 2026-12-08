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
