import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

/** Make a unique working filename beside the target, keeping the requested suffix. */
export function temporaryFileName(target, extension = '.tmp') {
  return `${target}.${process.pid}-${randomUUID()}${extension}`;
}

/** Flush a unique working file beside the target before placing it there (#213, #217). */
export function replaceFile(target, data, { mode, place = fs.renameSync, attempt = (step) => step() } = {}) {
  const temporary = temporaryFileName(target);
  try {
    attempt(() => fs.writeFileSync(temporary, data, { mode, flush: true }));
    attempt(() => place(temporary, target));
  } finally {
    try {
      fs.rmSync(temporary, { force: true });
    } catch { /* The working file may be held too. Keep the original result. */ }
  }
}

/** Strip a unique temp suffix or the bare .tmp left by older releases. */
export function temporaryFileTarget(file) {
  return file.replace(/(?:\.\d+-[0-9a-f-]{36})?\.tmp$/, '');
}
