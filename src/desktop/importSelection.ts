import { readFileAtPath } from '../backend/importFile';
import { fail } from '../domain/result';
import type { FileSystem } from '../ports';

/** The renderer can read only a path that its preload obtained from a selected File. */
export function pickedImports() {
  const selected = new Set<string>();
  const read: NonNullable<FileSystem['readPath']> = async (file) => {
    if (!selected.delete(file)) return fail({ kind: 'invalid', message: 'Choose the import file in the window' });
    return readFileAtPath(file);
  };
  return {
    add: (file: string) => selected.add(file),
    clear: () => selected.clear(),
    read,
  };
}
