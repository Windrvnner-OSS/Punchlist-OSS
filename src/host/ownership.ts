import { hostPathCaseKey } from '../backend/hostPath';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { makePrivateFolder } from '../backend/temporaryFile.mjs';
import { noted } from '../ports/errorNotes';
import type { Duplex } from 'node:stream';
import type { Install } from './install';
import { listenLocal, type LocalListener } from './localSocket';

/** Creates the install home because realpath requires it to exist. */
export async function installIdentity(install: Install): Promise<string> {
  makePrivateFolder(install.home);
  const home = await realpath(install.home);
  return createHash('sha256').update(hostPathCaseKey(home, install.platform)).digest('hex');
}

/** The Linux endpoint directory is left empty after shutdown for reuse (#1739). */
export async function ownershipEndpoint(install: Install): Promise<string> {
  const digest = await installIdentity(install);
  // #1739: A fixed Linux location keeps launchers with different TMPDIR values on the same endpoint.
  return install.platform === 'win32' ? `\\\\.\\pipe\\punchlist-${digest}` : `/tmp/punchlist-${digest}/host.sock`;
}

/** Startup must stop any work it initialized before rejecting. The caller closes the owner after shutdown. */
export async function startOwned<T>(
  install: Install,
  start: () => T | Promise<T>,
  accept: (peer: Duplex) => void = (peer) => { peer.destroy(); },
): Promise<{ value: T; owner: LocalListener }> {
  const owner = await listenLocal(await ownershipEndpoint(install), accept);
  try {
    return { value: await start(), owner };
  } catch (error) {
    // #1739: A cleanup failure must preserve the original startup error.
    await owner.close().catch((closeError) => noted(closeError, 'closing the owner after a failed start'));
    throw error;
  }
}
