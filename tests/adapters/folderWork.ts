import { expect, vi } from 'vitest';
import type { MemoryJournal } from './memoryJournal';
import type { Folder } from '../../src/backend/folder';

const methods = [
  'list', 'size', 'read', 'append', 'write', 'readJournalBytes', 'writeJournalBytes', 'syncJournalFile',
] as const;
type Method = typeof methods[number];
type Budget = Record<Method, number>;
type MeasuredFolder = Pick<Folder, 'list' | 'size' | 'read' | 'append' | 'write'>
  & Pick<MemoryJournal, 'readJournalBytes' | 'writeJournalBytes' | 'syncJournalFile'>;

/** Count the folder work without changing its results or relying on CPU or disk speed. */
export function folderWork(...folders: MeasuredFolder[]) {
  const calls = new Map<Method, number>();
  function wrap(folder: MeasuredFolder, method: Method) {
    const descriptor = Object.getOwnPropertyDescriptor(folder, method);
    const original = folder[method];
    Object.defineProperty(folder, method, {
      configurable: true,
      value(...args: unknown[]) {
        calls.set(method, (calls.get(method) ?? 0) + 1);
        return Reflect.apply(original, folder, args);
      },
    });
    return () => {
      if (descriptor) Object.defineProperty(folder, method, descriptor);
      else Reflect.deleteProperty(folder, method);
    };
  }
  const restore = folders.flatMap((folder) => methods.map((method) => wrap(folder, method)));
  return (label: string, main: Budget) => {
    for (const undo of restore) undo();
    for (const method of methods) {
      expect(calls.get(method) ?? 0, `${label} ${method} calls`).toBeLessThanOrEqual(main[method]);
    }
  };
}

/** These fixtures sync explicitly. Keep polling from adding work based on how long the CPU took. */
export function withoutBackgroundPolling(run: () => Promise<void>) {
  return async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await run();
    } finally {
      vi.useRealTimers();
    }
  };
}
