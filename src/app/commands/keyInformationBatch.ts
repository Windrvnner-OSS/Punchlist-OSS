import type { SectionOperation } from '../../ports';

type Moved = { heading: string } | 'removed';

/**
 * Operations apply in order to the memory as it stands, as Open WebUI's `apply_memory_operations` and Claude's
 * memory tool do. A section the batch already changed is followed by its handle: its heading may have moved, and its
 * text is the batch's own change, not a person's edit (#1739).
 */
export function followHandles() {
  const moved = new Map<string, Moved>();
  return {
    retarget(operation: SectionOperation): SectionOperation | string {
      if (operation.action === 'add') return operation;
      const state = moved.get(operation.handle);
      if (state === undefined) return operation;
      if (state === 'removed') return `${operation.handle} was removed earlier in this batch`;
      return { ...operation, heading: state.heading, shown: undefined };
    },
    record(operation: SectionOperation): void {
      if (operation.action === 'add') return;
      const heading = operation.action === 'rename' ? operation.newHeading : operation.heading;
      moved.set(operation.handle, operation.action === 'remove' ? 'removed' : { heading });
    },
  };
}
