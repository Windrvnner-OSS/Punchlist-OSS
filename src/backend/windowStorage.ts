import { deserialize, serialize } from 'node:v8';
import type { KeptImportChange, KeptImportPart, KeptImportRead } from '../ports';
import { updatedKeptParts } from '../ports/keptImportParts';
import type { Folder } from './logRepository';
import { windowLocal } from './windowLocal';

const IMPORTS = 'window-imports.data';

function importParts(text: string | null): KeptImportPart[] {
  if (text === null) return [];
  const parts: unknown = deserialize(Buffer.from(text, 'base64'));
  if (!Array.isArray(parts) || parts.some((part) => !validPart(part))) {
    throw new Error('The kept imports are unreadable');
  }
  return parts;
}

function validPart(part: KeptImportPart) {
  return part && typeof part.key === 'string' && typeof part.part === 'string' && Object.hasOwn(part, 'value');
}

function keptFiles(folder: Folder) {
  const load = () => importParts(folder.read(IMPORTS));
  return {
    async read(_onLateOpen: () => void): Promise<KeptImportRead> {
      try { return load(); } catch { return 'unavailable'; }
    },
    write(changes: readonly KeptImportChange[], replace = false): boolean {
      try {
        const kept = load();
        const next = updatedKeptParts(replace ? [] : kept, changes);
        folder.write(IMPORTS, serialize(next).toString('base64'));
        return true;
      } catch { return false; }
    },
  };
}

/** Install-wide, separate from the shared folder and its records. */
export function windowStorage(folder: Folder) {
  return { local: windowLocal(folder), keptImports: keptFiles(folder) };
}
