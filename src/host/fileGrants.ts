import { randomUUID } from 'node:crypto';
import { posix, win32 } from 'node:path';
import type { ImportFile } from '../app/importFile';
import { fail, invalid, notFound, ok, type Result } from '../domain/result';

export type FileGrant = string;

export type FileStageReply = { fileGrant: FileGrant } | { received: number };

type Staging = { name: string; chunks: Uint8Array[]; received: number };

function stagedFile({ name, chunks, received }: Staging): ImportFile {
  return {
    name,
    async arrayBuffer() {
      const copy = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) {
        copy.set(chunk, offset);
        offset += chunk.length;
      }
      return copy.buffer;
    },
  };
}

export function createFileGrants() {
  let pending: { grant: FileGrant; file: ImportFile } | undefined;
  let staging: Staging | undefined;

  function discardStaging() {
    staging = undefined;
  }

  function stage({ name, bytes, last = true }: {
    name: string; bytes: Uint8Array; last?: boolean;
  }): Result<FileStageReply> {
    const current = staging ?? { name, chunks: [], received: 0 };
    discardStaging();
    if (!name || name === '.' || name === '..' || posix.basename(name) !== name || win32.basename(name) !== name) {
      return fail(invalid('Expected a file name without a directory'));
    }
    if (current.name !== name) return fail(invalid('File chunks must have the same name'));
    current.chunks.push(new Uint8Array(bytes));
    current.received += bytes.byteLength;
    if (!last) {
      staging = current;
      return ok({ received: current.received });
    }
    const grant = randomUUID();
    pending = { grant, file: stagedFile(current) };
    return ok({ fileGrant: grant });
  }

  function take(grant: FileGrant): Result<ImportFile> {
    if (!pending || pending.grant !== grant) return fail(notFound('Unknown or spent file grant'));
    const { file } = pending;
    pending = undefined;
    return ok(file);
  }

  function clear() {
    pending = undefined;
    discardStaging();
  }

  return { stage, take, clear, discardStaging };
}
