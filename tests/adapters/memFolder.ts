// A folder kept in memory for tests that check how clients share what is stored, not how the disk keeps it.
// It is built on `Mem` (memRepo.ts) and is a plain object, so a test can spread it and replace one method.
// The disk's own behavior (flushed writes, busy retries) is tested on real folders in tests/backend/nodeFolder.test.ts.
import type { LockableFolder } from '../../src/backend/folder';
import { Mem } from './memRepo';

const fail = (code: string, name: string) => Object.assign(new Error(`${code}: ${name}`), { code });

type MemoryFolder = LockableFolder & Required<Pick<LockableFolder,
  'modifiedAt' | 'readBytes' | 'truncate' | 'move'
>>;

export function memFolder(): MemoryFolder {
  const mem = new Mem();
  const written = new Map<string, number>();
  let last = 0;
  // each write gets its own time, as the disk's sub-millisecond times do, so a rewrite is never taken for no change
  const stamp = (name: string) => {
    last = Math.max(Date.now(), last + 1);
    written.set(name, last);
  };
  return {
    list: () => mem.list(),
    size: (name) => mem.size(name),
    read: (name) => mem.read(name),
    modifiedAt: (name) => written.get(name) ?? 0,
    readBytes: (name) => { const text = mem.read(name); return text === null ? null : new TextEncoder().encode(text); },
    truncate(name, size) {
      mem.write(name, new TextDecoder().decode(new TextEncoder().encode(mem.read(name) ?? '').subarray(0, size)));
      stamp(name);
    },
    append(name, text) {
      mem.append(name, text);
      stamp(name);
    },
    write(name, text) {
      mem.write(name, text);
      stamp(name);
    },
    move(from, to) {
      const text = mem.read(from);
      if (text === null) throw fail('ENOENT', from);
      mem.files.delete(from);
      mem.write(to, text);
      stamp(to);
    },
    remove(name) {
      mem.files.delete(name);
      written.delete(name);
    },
    createExclusive(name) {
      if (mem.files.has(name)) throw fail('EEXIST', name);
      mem.write(name, '');
      stamp(name);
    },
  };
}
