import { expected } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import type { Folder } from './folder';

type InstallPlacement = { local: Pick<Folder, 'read'>; machine?: () => string; place?: string };

/** Whether a folder record (`place-<id>.json`) marks its id as left after a copy was found (#29). */
export function leftIn(record: string | null): boolean {
  try {
    return JSON.parse(record ?? 'null')?.left === true;
  } catch (error) {
    expected(error, SyntaxError);
    return false;
  }
}

/**
 * An id with no file left in the shared folder (#29): nothing there can tell a copy of this local folder from
 * this PC, so it is taken only when its folder record names this machine and Windows user. A copy on another PC
 * takes a new id.
 */
export function placedOnThisMachine(options: InstallPlacement, id: string): boolean {
  const here = options.machine?.();
  if (!options.place || !here) return false;
  try {
    const record = options.local.read(`place-${id}.json`);
    return JSON.parse(record ?? 'null')?.machine === here && !leftIn(record);
  } catch (error) {
    noted(error, 'reading a place note');
    return false;
  }
}
