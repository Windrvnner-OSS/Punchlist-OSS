import fs from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';

/**
 * #2451: Make the lock files beside a log look like they sit on a share that cannot identify files: lstat reports
 * inode 0 and birth time 0 for them. The real stat stays behind the wrapper, so isDirectory and the rest still work.
 */
export function shareWithoutFileIdentity() {
  const real = fs.lstatSync;
  const isLockFile = (name: string) => name.startsWith('.~lock.') || name.startsWith('~$');
  vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
    const stat = (real as (...args: unknown[]) => fs.BigIntStats | undefined)(target, options);
    if (!stat || !isLockFile(path.basename(String(target)))) return stat;
    return Object.assign(Object.create(stat), { ino: 0n, birthtimeNs: 0n });
  }) as typeof fs.lstatSync);
}
