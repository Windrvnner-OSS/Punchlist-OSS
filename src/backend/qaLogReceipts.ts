import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { chained, expected } from '../domain/errors';
import { sha256 } from '../domain/sha256';
import { windowsPath } from '../domain/sheets';
import { noted } from '../ports/errorNotes';
import { replaceFile } from './temporaryFile.mjs';

// #278: tie the name to the full original filename, including its extension and Windows case rules.
export const workingPrefix = (file: string) => `~qa-log-${sha256(windowsPath(file))}.`;
export const workingId = (file: string) => `${workingPrefix(file)}${randomUUID().replaceAll('-', '')}`;

/** A receipt precedes any linkless write to the live name, including a restore. */
export function logCopyReceipt(target: string, source: string, full: string, original?: string) {
  const folder = path.dirname(target);
  const id = path.join(folder, workingId(path.basename(target)));
  const relativeSource = path.relative(folder, source);
  let started = false;
  return {
    start() {
      // Do not expose bytes if the share refuses the receipt that would guard them.
      const bytes = JSON.stringify({ source: relativeSource, full, original });
      replaceFile(`${id}.pending`, bytes, { place: placeReceipt });
      started = true;
    },
    finish(error?: unknown) {
      if (!started || (error as { copyUnsettled?: boolean } | undefined)?.copyUnsettled) return;
      settleLogCopyReceipt(`${id}.pending`);
    },
  };
}

/** A refused rename can leave a complete receipt visible. Keep its source if the result is unconfirmed. */
function placeReceipt(staged: string, pending: string): void {
  try {
    fs.renameSync(staged, pending);
  } catch (error) {
    throw Object.assign(chained(`Could not place the Q&A publication receipt at ${pending}`, error), {
      copyUnsettled: true,
    });
  }
}

export function settleLogCopyReceipt(receipt: string): void {
  const completed = `${receipt.slice(0, -'.pending'.length)}.settled`;
  try {
    fs.writeFileSync(completed, '', { flag: 'wx', flush: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') expected(error, 'EEXIST');
    else throw chained(`Could not settle the Q&A publication receipt at ${receipt}`, error);
  }
}

export function logCopyState(folder: string): Set<string> {
  try {
    return new Set(fs.readdirSync(folder));
  } catch (error) {
    expected(error, 'ENOENT');
    return new Set();
  }
}

/** A receipt completed during the read can still have exposed partial bytes before it settled. */
export function checkLogCopyReceipts(
  folder: string, file: string, startedWith: Set<string>, bytes?: Uint8Array,
): string[] {
  const prefix = workingPrefix(file);
  const current = logCopyState(folder);
  let stamp: string | undefined;
  const verified: string[] = [];
  const observedComplete: string[] = [];
  for (const name of new Set([...startedWith, ...current])) {
    if (!name.startsWith(prefix) || !name.endsWith('.pending')) continue;
    if (startedWith.has(`${name.slice(0, -'.pending'.length)}.settled`)) continue;
    const receipt = path.join(folder, name);
    const { source, full, original } = readReceipt(receipt);
    stamp ??= bytes && sha256(bytes);
    const saved = path.resolve(folder, source);
    if (stamp === full && startedWith.has(name)) observedComplete.push(receipt);
    const known = stamp && (stamp === full || stamp === original);
    if (known || (bytes && isSeparateEdit(bytes, saved, full, receipt))) {
      verified.push(receipt);
      continue;
    }
    throw unresolvedPublication(receipt, saved);
  }
  for (const receipt of observedComplete) settleObservedPublication(receipt);
  return verified;
}

/** #278: After observing the full result, later deletions must not look like interrupted writes. */
function settleObservedPublication(receipt: string): void {
  try {
    settleLogCopyReceipt(receipt);
  } catch (error) {
    // The snapshot is already proven complete. An unavailable share must not make that snapshot unreadable.
    noted(error, `recording that the complete Q&A publication was read at ${receipt}`);
  }
}

/**
 * #278: A stopped exclusive write can leave only a prefix of the exact bytes it was writing. If the retained
 * source still verifies and the live bytes differ from that prefix, the receipt cannot explain away a peer edit.
 */
function isSeparateEdit(bytes: Uint8Array, source: string, full: string, receipt: string): boolean {
  let staged: Buffer;
  try {
    staged = fs.readFileSync(source);
  } catch (error) {
    throw chained(unresolvedPublication(receipt, source).message, error);
  }
  if (sha256(staged) !== full) return false;
  return !staged.subarray(0, bytes.length).equals(bytes);
}

function unresolvedPublication(receipt: string, source: string): Error {
  return new Error(`A Q&A publication is unresolved. See ${receipt} to recover the full workbook at ${source}`);
}

function readReceipt(file: string): { source: string; full: string; original?: string } {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw chained(`The Q&A publication receipt could not be read at ${file}`, error);
  }
}
