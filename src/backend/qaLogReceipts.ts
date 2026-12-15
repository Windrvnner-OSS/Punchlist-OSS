import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { chained, expected, isKind } from '../domain/errors';
import { sha256 } from '../domain/sha256';
import { windowsPath } from '../domain/sheets';
import { noted } from '../ports/errorNotes';
import { type LockIdentity, whoHasOpen } from './qaLogEditLock';
import { copyWithoutReplacing, discardClaim, moveThenCheck, replaceFile } from './temporaryFile.mjs';

// #278: tie the name to the full original filename, including its extension and Windows case rules.
export const workingPrefix = (file: string) => `~qa-log-${sha256(windowsPath(file))}.`;
export const workingId = (file: string) => `${workingPrefix(file)}${randomUUID().replaceAll('-', '')}`;

type CopyIntent = { original: string; recovery?: never } | { recovery: true; original?: never };
type CopyRecord = { source: string; full: string; original?: string; recovery?: true };

/** A receipt precedes any linkless write to the live name, including a restore. */
export function logCopyReceipt(target: string, source: string, full: string, intent: CopyIntent) {
  const folder = path.dirname(target);
  const id = path.join(folder, workingId(path.basename(target)));
  const relativeSource = path.relative(folder, source);
  const pending = `${id}.pending`;
  const bytes = JSON.stringify({ ...intent, full, source: relativeSource });
  let claim: fs.BigIntStats | undefined;
  return {
    start() {
      // Do not expose bytes if the share refuses the receipt that would guard them.
      replaceFile(pending, bytes, {
        place(staged, target) {
          const stagedClaim = fs.lstatSync(staged, { bigint: true });
          placeReceipt(staged, target);
          claim = stagedClaim;
        },
      });
    },
    finish(error?: unknown) {
      if (!claim || (error as { copyUnsettled?: boolean } | undefined)?.copyUnsettled) return;
      const marker = settleLogCopyReceipt(pending, path.basename(id));
      if (marker) tidyOwnedReceipt(pending, claim, bytes, marker);
    },
  };
}

/** A refused rename can leave a complete receipt visible. Keep its source if the result is unconfirmed. */
function placeReceipt(staged: string, pending: string): void {
  try {
    moveThenCheck(staged, pending);
  } catch (error) {
    throw Object.assign(chained(`Could not place the Q&A publication receipt at ${pending}`, error), {
      copyUnsettled: true,
    });
  }
}

const settledName = (receipt: string) => `${receipt.slice(0, -'.pending'.length)}.settled`;

type ReceiptMarker = { file: string; text: string; claim: fs.BigIntStats };

function settleLogCopyReceipt(receipt: string, text = ''): ReceiptMarker | undefined {
  const file = settledName(receipt);
  let handle: number;
  try {
    handle = fs.openSync(file, 'wx');
  } catch (error) {
    if (isKind(error, 'EEXIST')) {
      expected(error, 'EEXIST');
      return undefined;
    }
    throw chained(`Could not settle the Q&A publication receipt at ${receipt}`, error);
  }
  try {
    return writeReceiptMarker(file, text, handle);
  } catch (error) {
    throw chained(`Could not settle the Q&A publication receipt at ${receipt}`, error);
  }
}

function writeReceiptMarker(file: string, text: string, handle: number): ReceiptMarker {
  try {
    const claim = fs.fstatSync(handle, { bigint: true });
    fs.writeFileSync(handle, text, { flush: true });
    return { file, text, claim };
  } finally {
    fs.closeSync(handle);
  }
}

/** #278: Only the publisher can remove its own receipt, with the pending file retired first. */
function tidyOwnedReceipt(pending: string, claim: fs.BigIntStats, text: string, marker: ReceiptMarker): void {
  try {
    discardClaim(pending, claim, (bytes) => bytes.equals(Buffer.from(text)));
    if (fs.lstatSync(pending, { throwIfNoEntry: false })) return;
    discardClaim(marker.file, marker.claim, (bytes) => bytes.equals(Buffer.from(marker.text)));
  } catch (error) {
    noted(error, `tidying the settled Q&A publication at ${pending}`);
  }
}

/** #278: A linkless publication can start and settle between directory listings. Reject a moving snapshot. */
export function readLogSnapshot<T extends Uint8Array | undefined>(
  folder: string, file: string, read: () => T,
): T {
  const live = path.join(folder, file);
  const before = fs.statSync(live, { throwIfNoEntry: false });
  const state = logCopyState(folder);
  const bytes = read();
  if (!bytes) return bytes;
  const after = fs.statSync(live, { throwIfNoEntry: false });
  if (!before || !after || before.dev !== after.dev || before.ino !== after.ino
    || before.size !== after.size || bytes.length !== Number(after.size)
    || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
    throw new Error(`The Q&A workbook changed while it was being read at ${live}`);
  }
  settleMatchingReceipts(folder, file, state, bytes);
  return bytes;
}

function logCopyState(folder: string): Set<string> {
  try {
    return new Set(fs.readdirSync(folder));
  } catch (error) {
    expected(error, 'ENOENT');
    return new Set();
  }
}

function pendingNames(file: string, names: Set<string>, settled: Set<string>): string[] {
  const prefix = workingPrefix(file);
  return [...names].filter((name) => name.startsWith(prefix) && name.endsWith('.pending')
    && !settled.has(settledName(name)));
}

/** An occupied name needs no receipt permission to be read. Confirm only an exact published version. */
function settleMatchingReceipts(folder: string, file: string, entries: Set<string>, bytes: Uint8Array): void {
  const names = pendingNames(file, entries, entries);
  if (!names.length) return;
  const stamp = sha256(bytes);
  for (const name of names) {
    const receipt = path.join(folder, name);
    try {
      if (readReceipt(receipt)?.full === stamp) settleObservedPublication(receipt);
    } catch (error) {
      noted(error, `checking the Q&A publication receipt at ${receipt}`);
    }
  }
}

/** #278: The workbook reader or writer supplies the failure. A receipt only adds the recovery location. */
export function withPublicationContext(folder: string, file: string, cause: unknown): unknown {
  try {
    const entries = logCopyState(folder);
    for (const name of pendingNames(file, entries, entries)) {
      const receipt = path.join(folder, name);
      const record = readReceipt(receipt);
      if (record) cause = chained(unresolvedPublication(receipt, path.resolve(folder, record.source)).message, cause);
    }
    return cause;
  } catch (error) {
    return chained('Could not look up the Q&A recovery copy', new AggregateError([cause, error]));
  }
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

/** #2451: A restore of the live workbook, run with the lock identity that tells our lock files from others'. */
export type LogRestore = (identity?: LockIdentity) => boolean;

/**
 * Only a durable recovery intent authorizes re-creating an absent live name. The restore that intent asks for, or
 * undefined when there is none; finding it writes nothing (#2451).
 */
export function interruptedRestore(folder: string, file: string, names: string[]): LogRestore | undefined {
  const entries = new Set(names);
  const copies = pendingNames(file, entries, entries).flatMap((name) => {
    const receipt = path.join(folder, name);
    const record = readReceipt(receipt);
    if (record?.recovery !== true) return [];
    return [{ receipt, source: path.resolve(folder, record.source), full: record.full }];
  });
  if (!copies.length) return undefined;
  const [copy] = copies;
  if (!copies.every(({ full }) => full === copy.full)) throw unresolvedPublication(copy.receipt, copy.source);
  const live = path.join(folder, file);
  const context = unresolvedPublication(copy.receipt, copy.source).message;
  return (identity) => {
    if (!publishRecovery(live, copy.source, copy.full, context, identity)) return false;
    for (const { receipt } of copies) settleObservedPublication(receipt);
    return true;
  };
}

/**
 * Restore only at a free name, and check again for an owner before writing to the exclusive claim. A lock file that
 * is ours by the lock identity is no owner (#2451); with no identity every lock file is.
 */
export function publishRecovery(
  live: string, source: string, full: string, context: string, identity?: LockIdentity,
  write: (handle: number, bytes: Uint8Array) => void = fs.writeFileSync,
): boolean {
  const folder = path.dirname(live);
  const file = path.basename(live);
  if (whoHasOpen(folder, file, identity) !== null) return false;
  const ownerArrived = new Error(`Office opened the Q&A workbook at ${live}`);
  try {
    verifyRecoverySource(source, full, fs.readFileSync(source));
    copyWithoutReplacing(source, live, {
      cleanFailure: true,
      verifyClaim: true,
      write(handle, bytes) {
        if (whoHasOpen(folder, file, identity) !== null) throw ownerArrived;
        verifyRecoverySource(source, full, bytes);
        write(handle, bytes);
      },
    });
    return true;
  } catch (error) {
    if (error === ownerArrived) {
      noted(error, 'deferring Q&A workbook restoration');
      return false;
    }
    if (isKind(error, 'EEXIST', 'COPY_CLAIM_LOST') && !(error as { copyUnsettled?: boolean })?.copyUnsettled) {
      expected(error, 'EEXIST', 'COPY_CLAIM_LOST');
      return false;
    }
    throw chained(context, error);
  }
}

function verifyRecoverySource(source: string, full: string, bytes: Uint8Array): void {
  if (sha256(bytes) !== full) throw new Error(`The recovery workbook differs at ${source}`);
}

function unresolvedPublication(receipt: string, source: string): Error {
  return new Error(`A Q&A publication is unresolved. See ${receipt} to recover the full workbook at ${source}`);
}

function readReceipt(file: string): CopyRecord | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (isKind(error, 'ENOENT')) {
      expected(error, 'ENOENT');
      return undefined;
    }
    throw chained(`The Q&A publication receipt could not be read at ${file}`, error);
  }
}
