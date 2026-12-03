import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import type { Install } from './install';
import { listenLocal, type LocalListener } from './localSocket';

/**
 * Creates the install home because realpath requires it to exist.
 * The Linux /tmp/punchlist-<digest> directory is intentionally left empty after shutdown for reuse (#1739).
 */
export async function ownershipEndpoint(install: Install): Promise<string> {
  await mkdir(install.home, { recursive: true });
  const home = await realpath(install.home);
  const windows = install.platform === 'win32';
  const digest = createHash('sha256').update(windows ? home.toLowerCase() : home).digest('hex');
  // #1739: A fixed Linux location keeps launchers with different TMPDIR values on the same endpoint.
  return windows ? `\\\\.\\pipe\\punchlist-${digest}` : `/tmp/punchlist-${digest}/host.sock`;
}

/** Startup must stop any work it initialized before rejecting. The caller closes the owner after shutdown. */
export async function startOwned<T>(
  install: Install,
  start: () => T | Promise<T>,
): Promise<{ value: T; owner: LocalListener }> {
  const owner = await listenLocal(await ownershipEndpoint(install), (peer) => peer.destroy());
  try {
    return { value: await start(), owner };
  } catch (error) {
    // #1739: A cleanup failure must preserve the original startup error.
    await owner.close().catch(() => undefined);
    throw error;
  }
}
