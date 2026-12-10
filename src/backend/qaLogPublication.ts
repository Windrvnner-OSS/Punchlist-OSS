import fs from 'node:fs';
import { expected } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { placeWithoutReplacing } from './temporaryFile.mjs';

/** A peer that claims the live name first keeps it. */
export function claimLog(source: string, at: string): boolean {
  try {
    placeWithoutReplacing(source, at);
    return true;
  } catch (error) {
    expected(error, 'EEXIST');
    return false;
  }
}

export function restoreWorkingLog(aside: string, at: string): boolean {
  if (!claimLog(aside, at)) return false;
  tidy(aside);
  return true;
}

export function finishLogSave(at: string, aside: string, published: boolean, archived: boolean) {
  if (!aside || !fs.existsSync(aside)) return;
  try {
    if (!published && !fs.existsSync(at) && restoreWorkingLog(aside, at)) return;
    if (archived) tidy(aside);
  } catch (error) {
    noted(error, `restoring the saved log at ${aside}`);
  }
}

export function moveLiveLog(at: string, aside: string): boolean {
  try {
    fs.renameSync(at, aside);
    return true;
  } catch (error) {
    expected(error, 'EBUSY', 'EPERM', 'EACCES', 'ENOENT');
    return false;
  }
}

/** A working file held by another program stays for the next save to tidy. */
export function tidy(file: string) {
  try {
    fs.rmSync(file, { force: true });
  } catch (error) {
    noted(error, 'removing a temporary file');
  }
}
