import { realpath } from 'node:fs/promises';
import type { Duplex } from 'node:stream';
import { makePrivateFolder } from '../backend/temporaryFile.mjs';
import { hostPathCaseKey } from '../backend/hostPath';
import { sha256 } from '../domain/sha256';
import { noted } from '../ports/errorNotes';
import type { Install } from './install';
import { listenLocal, type LocalListener } from './localSocket';

/** Creates the install home because realpath requires it to exist. */
export async function installIdentity(install: Install): Promise<string> {
  makePrivateFolder(install.home);
  const home = await realpath(install.home);
  return sha256(hostPathCaseKey(home, install.platform));
}

/** The install's identity and its ownership endpoint, derived together from one look at the install home (#2275). */
export async function ownershipAddress(install: Install): Promise<{ installId: string; endpoint: string }> {
  const installId = await installIdentity(install);
  // #1739: A fixed Linux location keeps launchers with different TMPDIR values on the same endpoint.
  const endpoint = install.platform === 'win32'
    ? `\\\\.\\pipe\\punchlist-${installId}` : `/tmp/punchlist-${installId}/host.sock`;
  return { installId, endpoint };
}

/** The Linux endpoint directory is left empty after shutdown for reuse (#1739). */
export async function ownershipEndpoint(install: Install): Promise<string> {
  return (await ownershipAddress(install)).endpoint;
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
