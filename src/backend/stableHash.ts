import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { statKey, type FileStat } from './statKey';

export function checkFileStat(file: string, before: FileStat): void {
  if (statKey(before) !== statKey(fs.statSync(file))) {
    throw Object.assign(new Error(`${file} changed while it was being read`), { code: 'FILE_CHANGED' });
  }
}

export function stableHash(file: string, before: FileStat): string {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(1 << 20);
  const descriptor = fs.openSync(file, 'r');
  try {
    for (let size = fs.readSync(descriptor, buffer); size > 0; size = fs.readSync(descriptor, buffer)) {
      hash.update(buffer.subarray(0, size));
    }
  } finally {
    fs.closeSync(descriptor);
  }
  checkFileStat(file, before);
  return hash.digest('hex');
}
