import { randomUUID } from 'node:crypto';
import { chained, expected, isKind } from '../domain/errors';
import { bytePlacementPhase } from './publishedBytes';
import type { PublishedFolder } from './sharedFolderAdapter';
import { combineErrors } from './sharedSavePlacement';
import { inspectPublished } from './sharedSaveRecovery';

type ProbeFolder = Pick<PublishedFolder, 'publishExclusiveBytes' | 'readPublishedBytes' | 'removeDurable'>;

/** Probe only this filesystem boundary. A sync client has not acknowledged peer delivery. */
export function probeSharedFolder(folder: ProbeFolder): { scope: 'local' } {
  const name = `sealed-probe-${randomUUID()}`;
  const bytes = Buffer.from([0, 255, 128]);
  let cleanup = false;
  let failure: unknown;
  try {
    folder.publishExclusiveBytes(name, bytes);
    cleanup = true;
    proveExclusiveProbe(folder, name);
    const proof = inspectPublished(() => folder.readPublishedBytes(name), name, bytes);
    if (proof.kind !== 'exact') throw proof.error ?? new Error(`Probe readback differs: ${name}`);
  } catch (error) {
    cleanup ||= bytePlacementPhase(error) === 'after' && !isKind(error, 'EEXIST');
    failure = chained(`Probing local folder placement at ${name}`, error);
  }
  if (cleanup) {
    try {
      folder.removeDurable(name);
    } catch (error) {
      throw combineErrors(`Removing local placement probe ${name}`, failure, error);
    }
  }
  if (failure) throw failure;
  return { scope: 'local' };
}

function proveExclusiveProbe(folder: ProbeFolder, name: string): void {
  try {
    folder.publishExclusiveBytes(name, Buffer.from([0]));
  } catch (error) {
    expected(error, 'EEXIST');
    return;
  }
  throw new Error(`Probe replaced an existing entry: ${name}`);
}
