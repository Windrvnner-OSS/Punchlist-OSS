import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from '../domain/sha256';
import { fail, ok, type Result } from '../domain/result';
import type { DocRecord } from './documents';
import { makeStagingFolder } from './temporaryFile.mjs';

export async function readIndexedBytes(
  file: string, record: Pick<DocRecord, 'name' | 'hash'>,
): Promise<Result<Buffer>> {
  const bytes = await fs.promises.readFile(file);
  if (sha256(bytes) !== record.hash) {
    return fail({ kind: 'conflict', message: `${record.name} changed since it was indexed.` });
  }
  return ok(bytes);
}

/** #1766: the verified bytes saved beside the original's name, so a conversion cannot read a later save of the file. */
export async function stageVerifiedBytes(
  directory: string, file: string, bytes: Uint8Array, owner?: string, retained = false,
) {
  const stage = makeStagingFolder(directory, owner, { retained });
  const staged = path.join(stage, path.basename(file));
  const remove = () => fs.rmSync(stage, { recursive: true, force: true });
  try {
    await fs.promises.writeFile(staged, bytes);
    return { staged, remove };
  } catch (error) {
    remove();
    throw error;
  }
}
