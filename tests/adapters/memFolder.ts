// A folder kept in memory for tests that check how clients share what is stored, not how the disk keeps it.
// It is built on `Mem` (memRepo.ts) and is a plain object, so a test can spread it and replace one method.
// The disk's own behavior (flushed writes, busy retries) is tested on real folders in tests/backend/nodeFolder.test.ts.
import type { LockableFolder } from '../../src/backend/folder';
import { Mem } from './memRepo';

const fail = (code: string, name: string) => Object.assign(new Error(`${code}: ${name}`), { code });

export function memFolder(): Omit<Required<LockableFolder>, 'pathOf' | 'journalCursor'> {
  const mem = new Mem();
  return {
    list: () => mem.list(),
    size: (name) => mem.size(name),
    read: (name) => mem.read(name),
    modifiedAt: (name) => mem.modifiedAt(name),
    readBytes: (name) => { const text = mem.read(name); return text === null ? null : new TextEncoder().encode(text); },
    hasTornTail(name) {
      const text = mem.read(name);
      return Boolean(text && !text.endsWith('\n'));
    },
    truncate(name, size) {
      mem.write(name, new TextDecoder().decode(new TextEncoder().encode(mem.read(name) ?? '').subarray(0, size)));
    },
    append: (name, text) => mem.append(name, text),
    write: (name, text) => mem.write(name, text),
    move(from, to) {
      const text = mem.read(from);
      if (text === null) throw fail('ENOENT', from);
      mem.files.delete(from);
      mem.write(to, text);
    },
    placeWithoutReplacing(from, to) {
      if (mem.files.has(to)) throw fail('EEXIST', to);
      const text = mem.read(from);
      if (text === null) throw fail('ENOENT', from);
      mem.write(to, text);
    },
    remove(name) {
      mem.files.delete(name);
    },
    createExclusive(name) {
      if (mem.files.has(name)) throw fail('EEXIST', name);
      mem.write(name, '');
    },
  };
}
