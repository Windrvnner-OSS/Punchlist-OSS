import { randomUUID } from 'node:crypto';

/** Make a unique working filename beside the target, keeping the requested suffix. */
export function temporaryFileName(target, extension = '.tmp') {
  return `${target}.${process.pid}-${randomUUID()}${extension}`;
}

/** Strip a unique temp suffix or the bare .tmp left by older releases. */
export function temporaryFileTarget(file) {
  return file.replace(/(?:\.\d+-[0-9a-f-]{36})?\.tmp$/, '');
}
