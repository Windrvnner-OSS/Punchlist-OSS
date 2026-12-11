import fs from 'node:fs';
import path from 'node:path';
import { chained, expected, isKind } from '../domain/errors';
import { errorText, fail, ok, type Result } from '../domain/result';
import { sha256 } from '../domain/sha256';
import { noted } from '../ports/errorNotes';
import { isolateClaim, isRetainedStagingFolder, placeWithoutReplacing } from './temporaryFile.mjs';
import { stageVerifiedBytes } from './verifiedDocumentBytes';

type FailedCopy = { workingFileKept?: boolean; copyClaim?: fs.BigIntStats };
type PartialCopy = { hash: string; claim: fs.BigIntStats };

const claimName = ({ dev, ino, birthtimeNs }: fs.BigIntStats) => `claim-${dev}-${ino}-${birthtimeNs}`;

/** Keep the exclusive identity beside the reported full source so a restarted host can retry. */
function recordPartial(staged: string, claim: fs.BigIntStats) {
  try {
    fs.writeFileSync(path.join(path.dirname(staged), claimName(claim)), '', { flag: 'wx', mode: 0o600, flush: true });
  } catch (error) {
    noted(error, `recording the attachment claim for the full copy at ${staged}`);
  }
}

function hasMatchingSource(directory: string, at: string, claim: fs.BigIntStats, bytes: Uint8Array) {
  try {
    if (!fs.lstatSync(path.join(directory, claimName(claim)), { throwIfNoEntry: false })?.isFile()) return false;
    const staged = path.join(directory, path.basename(at));
    return fs.lstatSync(staged).isFile() && fs.readFileSync(staged).equals(bytes);
  } catch (error) {
    expected(error, 'ENOENT');
    return false;
  }
}

function savedClaim(at: string, bytes: Uint8Array): fs.BigIntStats | undefined {
  const claim = fs.lstatSync(at, { bigint: true, throwIfNoEntry: false });
  if (!claim?.isFile() || claim.ino === 0n || claim.birthtimeNs === 0n) return;
  const parent = path.dirname(at);
  const found = fs.readdirSync(parent, { withFileTypes: true }).some(entry =>
    isRetainedStagingFolder(entry.name) && entry.isDirectory() &&
    hasMatchingSource(path.join(parent, entry.name), at, claim, bytes));
  if (found) return claim;
}

function matchesAttachment(at: string, bytes: Uint8Array) {
  return fs.lstatSync(at, { throwIfNoEntry: false })?.isFile() && fs.readFileSync(at).equals(bytes);
}

function acceptExisting(at: string, bytes: Uint8Array, error: unknown): Result<void> {
  expected(error, 'EEXIST');
  if (matchesAttachment(at, bytes)) return ok(undefined);
  const message = `A different file already occupies the attachment path ${at}: ${errorText(error)}`;
  return fail({ kind: 'conflict', message });
}

/** Report a displaced name without giving up the complete staged attachment (#2108). */
function retainedAttachmentError(staged: string, error: unknown): { error: unknown; claim?: fs.BigIntStats } | null {
  if (isKind(error, 'COPY_CLAIM_LOST')) {
    return { error: chained(`The full attachment was kept at ${staged}`, error) };
  }
  const failure = error as FailedCopy | null;
  return failure?.workingFileKept ? { error, claim: failure.copyClaim } : null;
}

/** Recover only an exclusive claim whose full source was kept, never a peer's unrelated file. */
export function attachmentFiles(owner: string) {
  const partials = new Map<string, PartialCopy>();

  function settlePartial(at: string, bytes: Uint8Array, hash: string): boolean {
    const previous = partials.get(at);
    const claim = previous?.hash === hash ? previous.claim : savedClaim(at, bytes);
    if (!claim) return false;
    // The failed copy can still be open. Isolate it without unlinking it or overwriting a newer claim.
    const full = Buffer.from(bytes);
    isolateClaim(at, claim, (copy) => copy.equals(full.subarray(0, copy.length)));
    partials.delete(at);
    return true;
  }

  async function stage(at: string, bytes: Uint8Array) {
    const { staged, remove } = await stageVerifiedBytes(path.dirname(at), at, bytes, owner, true);
    let retained = false;

    function claimNameOnce() {
      try {
        placeWithoutReplacing(staged, at, undefined, { verifyClaim: true, independent: true });
      } catch (error) {
        const kept = retainedAttachmentError(staged, error);
        if (!kept) throw error;
        retained = true;
        if (kept.claim) {
          partials.set(at, { hash: sha256(bytes), claim: kept.claim });
          recordPartial(staged, kept.claim);
        }
        throw kept.error;
      }
    }

    function retryPartial(error: unknown): Result<void> {
      if (!settlePartial(at, bytes, sha256(bytes))) return acceptExisting(at, bytes, error);
      try {
        claimNameOnce();
      } catch (retry) {
        if (retained) throw retry;
        return acceptExisting(at, bytes, retry);
      }
      return ok(undefined);
    }

    function place(): Result<void> {
      try {
        claimNameOnce();
      } catch (error) {
        if (retained || !isKind(error, 'EEXIST')) throw error;
        if (matchesAttachment(at, bytes)) return ok(undefined);
        return retryPartial(error);
      }
      return ok(undefined);
    }
    return { staged, place, remove: () => { if (!retained) remove(); } };
  }
  return { stage };
}
