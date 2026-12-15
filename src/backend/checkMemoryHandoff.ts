import type { MemoryChange } from '../domain/dealMemory';

const releaseOnRefusal = new WeakMap<MemoryChange[], () => void>();

/** A refused foreground write leaves its journal entries available to the shared check. */
export function reserveCheckMemory(
  memory: MemoryChange[] | undefined, release: () => void,
) {
  if (memory?.length) releaseOnRefusal.set(memory, release);
}

export function releaseCheckMemory(memory: MemoryChange[]) {
  const release = releaseOnRefusal.get(memory);
  releaseOnRefusal.delete(memory);
  release?.();
}
