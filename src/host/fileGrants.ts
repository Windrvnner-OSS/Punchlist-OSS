import { randomUUID } from 'node:crypto';
import { posix, win32 } from 'node:path';
import type { ImportFile } from '../app/importFile';
import { fail, invalid, notFound, ok, type Result } from '../domain/result';

export type FileGrant = string;

export function createFileGrants() {
  let pending: { grant: FileGrant; file: ImportFile } | undefined;

  function stage({ name, bytes }: { name: string; bytes: Uint8Array }): Result<FileGrant> {
    if (!name || name === '.' || name === '..' || posix.basename(name) !== name || win32.basename(name) !== name) {
      return fail(invalid('Expected a file name without a directory'));
    }
    const copied = new Uint8Array(bytes);
    const grant = randomUUID();
    pending = { grant, file: { name, arrayBuffer: async () => copied.slice().buffer } };
    return ok(grant);
  }

  function take(grant: FileGrant): Result<ImportFile> {
    if (!pending || pending.grant !== grant) return fail(notFound('Unknown or spent file grant'));
    const { file } = pending;
    pending = undefined;
    return ok(file);
  }

  function clear() {
    pending = undefined;
  }

  return { stage, take, clear };
}
