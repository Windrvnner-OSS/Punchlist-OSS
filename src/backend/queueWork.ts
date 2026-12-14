import type PQueue from 'p-queue';

/** Cancel queue admission on stop. Running work keeps its slot until its own cleanup is done. */
export function queueWork<T>(queue: PQueue, work: () => Promise<T>, priority: number, stop?: AbortSignal) {
  if (!stop) return queue.add(work, { priority });
  const waiting = AbortSignal.any([stop]);
  const admission = new AbortController();
  const leave = () => admission.abort(waiting.reason);
  if (waiting.aborted) leave();
  else waiting.addEventListener('abort', leave, { once: true });
  return queue.add(() => {
    waiting.removeEventListener('abort', leave);
    if (stop.aborted) throw stop.reason;
    return work();
  }, { priority, signal: admission.signal }).finally(() => waiting.removeEventListener('abort', leave));
}
