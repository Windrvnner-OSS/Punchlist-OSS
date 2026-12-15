import type { MemoryChange } from '../domain/dealMemory';

const releaseOnRefusal = new WeakMap<MemoryChange[], () => void>();

/** A refused foreground write leaves its journal entries available to the shared check. */
export function reserveCheckMemory(
  memory: MemoryChange[] | undefined, release: () => void,
) {
  if (!memory?.length) return;
  const earlier = releaseOnRefusal.get(memory);
  releaseOnRefusal.set(memory, () => {
    earlier?.();
    release();
  });
}

export function releaseCheckMemory(memory: MemoryChange[]) {
  const release = releaseOnRefusal.get(memory);
  releaseOnRefusal.delete(memory);
  release?.();
}
