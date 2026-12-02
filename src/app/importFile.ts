import { errorText, fail, failedWith, ok, type Result } from '../domain/result';
import { settled } from './settled';
import type { Store } from './store';

export type ImportFile = { name: string; arrayBuffer(): Promise<ArrayBuffer> };
export type ImportSource = ImportFile | string;
type OpenedImport = { name: string; bytes: Uint8Array };

export const importSourceName = (source: ImportSource) => typeof source === 'string' ? source : source.name;

/**
 * Desktop selections carry their native path. The browser demo reads the File supplied by the picker. A read that
 * throws fails with the error's own text, after `what` when the caller says what it was doing (#1643).
 */
export async function openImportFile(store: Store, source: ImportSource, what?: string): Promise<Result<OpenedImport>> {
  if (typeof source === 'string') {
    const files = store.services.fs;
    return files.readPath
      ? settled(() => files.readPath!(source))
      : fail({ kind: 'rejected', message: 'This backend cannot read an import by path' });
  }
  try {
    const files = store.services?.fs;
    if (files?.readPath && source instanceof File) {
      const path = files.pathFor?.(source);
      if (path) return await settled(() => files.readPath!(path));
    }
    return ok({ name: source.name, bytes: new Uint8Array(await source.arrayBuffer()) });
  } catch (error) {
    return what ? failedWith(what, error) : fail({ kind: 'failed', message: errorText(error) });
  }
}
