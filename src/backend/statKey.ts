import type { Stats } from 'node:fs';

export type FileStat = Pick<Stats, 'size' | 'mtimeMs' | 'ctimeMs' | 'ino'>;

/** A cache hint only. The SHA-256 of the bytes identifies the document. */
export function statKey({ size, mtimeMs, ctimeMs, ino }: FileStat): string {
  return `${size}:${mtimeMs}:${ctimeMs}:${ino}`;
}
