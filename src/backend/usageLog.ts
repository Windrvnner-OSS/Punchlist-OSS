import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { control } from '../control';
import type { UsageEntry, UsageFilter, UsageLine, UsageRun } from '../ports/usage';
import type { Folder } from './logRepository';

const file = 'usage.jsonl';
/** The older file of the log; it is deleted when the two files would pass the cap (Decision: drop the oldest). */
const olderFile = 'usage.old.jsonl';
const count = z.number().int().nonnegative();
/** A call row is written as these values in this order, without their names: the log is about half the size. */
const rowFields = [
  'kind', 'model', 'calls', 'docs', 'sent', 'received',
  'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'unreported',
] as const;
const rowSchema = z.tuple([
  z.string(), z.string(), count, count, count, count, count, count, count, count, count,
]).transform((values) => {
  const named = rowFields.map((field, index) => [field, values[index]]);
  return Object.fromEntries(named) as unknown as UsageLine;
});
const runSchema = z.object({
  run: z.string(), dealId: z.string().optional(), at: z.string().datetime({ offset: true }),
  calls: z.array(rowSchema),
});

function encodedRun(entry: UsageRun): string {
  const calls = entry.calls.map((row) => rowFields.map((field) => row[field]));
  return JSON.stringify({ ...entry, calls });
}

function wholeFileLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** Each line of one file, with its number in that file; a damaged one names the older file, since two are read. */
function entriesOf(text: string, older: boolean): UsageEntry[] {
  return wholeFileLines(text).map((raw, index) => readEntry(raw, index, older ? ` (${olderFile})` : ''));
}

function readEntry(raw: string, index: number, where: string): UsageEntry {
  try {
    const result = runSchema.safeParse(JSON.parse(raw));
    if (result.success) return result.data;
  } catch { /* a damaged line does not cost the other lines in the file */ }
  return { line: index + 1, raw, error: `Damaged usage log line${where}` };
}

export function matchesUsage(entry: UsageRun, filter?: UsageFilter): boolean {
  return (!filter?.dealId || entry.dealId === filter.dealId)
    && (!filter?.since || Date.parse(entry.at) >= Date.parse(filter.since));
}

type UsageFolder = Pick<Folder, 'append' | 'read'>
  & Partial<Pick<Folder, 'move' | 'remove' | 'modifiedAt' | 'write'>> & { createExclusive?(name: string): void };

const claimFile = 'usage.rotating';
/** A claim older than this was left by a process that stopped part-way (Decision: rotation is claimed). */
const staleClaimMs = 30_000;

/**
 * Before a run that would take the current file past half the cap, or the two files past the cap, the older file is
 * deleted and the current file becomes the older one, so the two together never pass the cap and at least about
 * half of it is always kept. When the current file and the new run alone are over the cap (runs larger than half of
 * it), the current file is deleted too. Nothing is rewritten, so a run another process appends meanwhile is never
 * lost. Only one process rotates at a time (a claim file), and it reads both files again once it holds the claim,
 * so a decision made on a read another process has since rotated does nothing. A folder type that cannot move,
 * remove or claim files keeps one growing file. Returns whether the current file was moved aside or deleted.
 */
function rotateBefore(local: UsageFolder, current: string, run: string): boolean {
  if (!wantsRotation(local, current, run) || !local.move || !local.remove || !local.createExclusive) return false;
  const token = claimRotation(local);
  if (token === null) return false;
  try {
    const now = local.read(file) ?? '';
    return ownsClaim(local, token) && wantsRotation(local, now, run) && rotate(local, now, run);
  } catch {
    return false; // the next run tries again
  } finally {
    if (ownsClaim(local, token)) releaseClaim(local);
  }
}

function wantsRotation(local: UsageFolder, current: string, run: string): boolean {
  const cap = control.debug.usageLogBytes;
  const currentSize = Buffer.byteLength(current) + Buffer.byteLength(run);
  const older = Buffer.byteLength(local.read(olderFile) ?? '');
  const halfFull = current !== '' && currentSize > cap / 2;
  return halfFull || older + currentSize > cap;
}

function rotate(local: UsageFolder, current: string, run: string): boolean {
  local.remove?.(olderFile);
  if (current === '') return false;
  if (Buffer.byteLength(current) + Buffer.byteLength(run) > control.debug.usageLogBytes) local.remove?.(file);
  else local.move?.(file, olderFile);
  return true;
}

/**
 * Takes the rotation claim and returns the token written in it, or null when another process holds it. A stale claim
 * is removed first. The token lets the holder see that a process taking over a stale claim has replaced its own.
 */
function claimRotation(local: UsageFolder): string | null {
  try {
    const held = local.read(claimFile) !== null;
    if (held && Date.now() - (local.modifiedAt?.(claimFile) ?? Date.now()) > staleClaimMs) local.remove?.(claimFile);
    local.createExclusive?.(claimFile);
    const token = randomUUID();
    local.write?.(claimFile, token);
    return token;
  } catch {
    return null;
  }
}

function ownsClaim(local: UsageFolder, token: string): boolean {
  return local.read(claimFile) === token;
}

function releaseClaim(local: UsageFolder): void {
  try {
    local.remove?.(claimFile);
  } catch { /* a stale claim is removed by the next run */ }
}

export function usageLog(local: UsageFolder) {
  return {
    append(entry: UsageRun) {
      // Keep a torn tail (a write another process left half done) visible without gluing the next run to it.
      const tail = local.read(file) ?? '';
      const text = `${encodedRun(entry)}\n`;
      const moved = rotateBefore(local, tail, text);
      const lead = !moved && tail && !tail.endsWith('\n') ? '\n' : '';
      local.append(file, lead + text);
    },
    async read(filter?: UsageFilter): Promise<UsageEntry[]> {
      // Each file is split on its own, so a torn last line of the older file never joins the first of the newer.
      const entries = [...entriesOf(local.read(olderFile) ?? '', true), ...entriesOf(local.read(file) ?? '', false)];
      return entries.filter((entry) => 'error' in entry || matchesUsage(entry, filter));
    },
  };
}
