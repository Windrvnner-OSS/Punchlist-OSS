import { readFile } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { fail, failedWith, ok } from '../../src/domain/result';
import type { FileSystem } from '../../src/ports';

export const readFileAtPath: NonNullable<FileSystem['readPath']> = async (file) => {
  if (typeof file !== 'string' || !isAbsolute(file)) {
    return fail({ kind: 'invalid', message: 'Give the full path of the import file' });
  }
  try {
    return ok({ name: basename(file), bytes: new Uint8Array(await readFile(file)) });
  } catch (error) {
    return failedWith('The file could not be opened', error);
  }
};
