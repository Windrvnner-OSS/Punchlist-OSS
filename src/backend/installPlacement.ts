import { expected } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import type { Folder } from './folder';

type InstallPlacement = { local: Pick<Folder, 'read'>; machine?: () => string; place?: string };

/** Reject malformed place notes before recording new ownership evidence over them. */
export function placeNoteDamage(text: string): unknown {
  try {
    const note = JSON.parse(text);
    if (typeof note?.place !== 'string' || (note.machine !== undefined && typeof note.machine !== 'string')
      || (note.left !== undefined && typeof note.left !== 'boolean')) {
      return new Error('The saved install placement is unreadable');
    }
  } catch (error) {
    return error;
  }
}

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

/** What this PC keeps about itself, and a spare copy of it. */
export const INSTALL = 'install.json';
export const SPARE = 'install.spare.json';

/** An unreadable file is not an absent file and must not become eligible for replacement. */
export function readInstallText(folder: Folder, name: string): { text?: string | null; error?: unknown } {
  try {
    return { text: folder.read(name) };
  } catch (error) {
    noted(error, `reading ${name}`);
    return { error };
  }
}

/** Keep a damaged record before replacing it. Retrying a start does not create another copy. */
export function keepDamagedInstallText(folder: Folder, name: string, text: string, clock: () => string): void {
  const base = name.replace(/\.json$/, '');
  if (folder.list().some((file) => file.startsWith(`${base}.damaged-`) && folder.read(file) === text)) return;
  const stem = `${base}.damaged-${clock().replace(/[:.]/g, '-')}`;
  let file = `${stem}.json`;
  for (let suffix = 2; folder.read(file) !== null; suffix++) file = `${stem}-${suffix}.json`;
  folder.write(file, text);
}

/** Write the spare first, but never overwrite a record when its read or set-aside was refused. */
export function saveInstallRecords(folder: Folder, text: string, was: (string | null | undefined)[]): void {
  const [primary, spare] = was;
  if (spare !== undefined && spare !== text) {
    try {
      folder.write(SPARE, text);
    } catch (error) {
      if (primary !== text) throw error;
      noted(error, 'saving the install spare');
    }
  }
  if (primary !== undefined && primary !== text) folder.write(INSTALL, text);
}
