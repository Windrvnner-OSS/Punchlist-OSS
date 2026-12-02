import type { KeptImportChange, KeptImportPart, KeptImportRead, KeptImports } from '../ports';
import { updatedKeptParts } from '../ports/keptImportParts';

const DATABASE = 'dil-kept-imports';
const STORE = 'parts';
const VERSION = 1;

/** The browser demo’s kept imports and the desktop upgrade source. */
export class IndexedKeptImports implements KeptImports {
  private database: IDBDatabase | null = null;

  close() { this.database?.close(); }

  read(onLateOpen: () => void): Promise<KeptImportRead> {
    return new Promise((resolve) => {
      const factory = databaseFactory();
      if (!factory) {
        resolve('memory');
        return;
      }
      let request: IDBOpenDBRequest;
      try {
        request = factory.open(DATABASE, VERSION);
      } catch {
        resolve('unavailable');
        return;
      }
      let blocked = false;
      request.onupgradeneeded = () => createStore(request.result);
      request.onerror = () => resolve('unavailable');
      request.onblocked = () => {
        blocked = true;
        resolve('unavailable');
      };
      request.onsuccess = () => {
        this.database = request.result;
        if (blocked) onLateOpen();
        else void readParts(request.result).then(resolve);
      };
    });
  }

  write(changes: readonly KeptImportChange[], replace = false): Promise<boolean> {
    return new Promise((resolve) => {
      let transaction: IDBTransaction | undefined;
      try {
        if (!this.database) {
          resolve(false);
          return;
        }
        transaction = this.database.transaction(STORE, 'readwrite');
        const failed = () => resolve(false);
        transaction.oncomplete = () => resolve(true);
        // A later edit can arrive between a request error and its transaction abort.
        transaction.onerror = failed;
        transaction.onabort = failed;
        const entries = transaction.objectStore(STORE);
        if (replace) entries.clear();
        for (const change of changes) {
          // Arrays sort after strings, so this range covers every part of one import.
          if ('drop' in change) entries.delete(IDBKeyRange.bound([change.key], [change.key, []]));
          else entries.put(change.value, [change.key, change.part]);
        }
        transaction.commit?.();
      } catch {
        try { transaction?.abort(); } catch { /* The transaction already ended. */ }
        resolve(false);
      }
    });
  }
}

function databaseFactory() {
  try { return globalThis.indexedDB; } catch { return undefined; }
}

function createStore(database: IDBDatabase) {
  for (const name of [...database.objectStoreNames]) database.deleteObjectStore(name);
  database.createObjectStore(STORE);
}

function readParts(database: IDBDatabase): Promise<KeptImportRead> {
  return new Promise((resolve) => {
    const parts: KeptImportPart[] = [];
    try {
      const all = database.transaction(STORE, 'readonly').objectStore(STORE).openCursor();
      all.onsuccess = () => {
        const cursor = all.result;
        if (!cursor) {
          resolve(parts);
          return;
        }
        const key = cursor.key as unknown;
        if (Array.isArray(key) && typeof key[0] === 'string' && typeof key[1] === 'string') {
          parts.push({ key: key[0], part: key[1], value: cursor.value });
        }
        cursor.continue();
      };
      all.onerror = () => resolve('unavailable');
    } catch {
      resolve('unavailable');
    }
  });
}

/** The headless stand-in snapshots values and applies each batch atomically like IndexedDB. */
export class MemoryKeptImports implements KeptImports {
  private parts: KeptImportPart[] = [];

  async read(): Promise<KeptImportPart[]> {
    return structuredClone(this.parts);
  }

  async write(changes: readonly KeptImportChange[], replace = false): Promise<boolean> {
    try {
      this.parts = updatedKeptParts(replace ? [] : this.parts, structuredClone(changes));
      return true;
    } catch { return false; }
  }
}
