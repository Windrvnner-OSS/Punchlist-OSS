import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expected } from '../domain/errors';

/** The bytes of a file beside the host, or nothing when the build did not write it. */
function beside(entry: string, name: string): Buffer {
  try {
    return readFileSync(path.join(path.dirname(entry), name));
  } catch (error) {
    expected(error, 'ENOENT');
    return Buffer.alloc(0);
  }
}

/**
 * #1958: Names the build of a host, so a host and the client that would launch it agree only when they are the same
 * build. It is the hash of the host's entry file and of `host.build`, the hash of every module's source that the
 * build wrote beside it (scripts/host-build.mjs), which a comment or a stripped line still changes. A host that is
 * not built (a source run) is named `unbuilt`.
 */
export function hostBuildId(entry: string): string {
  try {
    return createHash('sha256').update(readFileSync(entry)).update(beside(entry, 'host.build')).digest('hex');
  } catch (error) {
    expected(error, 'ENOENT');
    return 'unbuilt';
  }
}
