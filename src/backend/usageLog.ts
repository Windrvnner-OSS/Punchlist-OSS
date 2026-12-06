import { z } from 'zod';
import { control } from '../control';
import type { UsageEntry, UsageFilter, UsageLine, UsageRun } from '../ports/usage';
import type { Folder } from './logRepository';

const file = 'usage.jsonl';
/** The earlier half of the log; it is deleted when the current file fills (Decision: drop the oldest). */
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

type UsageFolder = Pick<Folder, 'append' | 'read'> & Partial<Pick<Folder, 'move' | 'remove'>>;

/**
 * Before a run that would take the current file past half the cap, the current file becomes the older file and the
 * previous older file is deleted, so the two together never pass the cap. Nothing is rewritten, so a run another
 * process appends meanwhile is never lost. A current file that is empty is never moved, and a folder type that
 * cannot move or remove files (the `Folder` interface makes both optional) keeps one growing file.
 * When the current file and the new run together are over the whole cap (runs larger than half of it), the current
 * file is deleted too, so the cap holds. Returns whether the current file was moved aside or deleted.
 */
function rotateBefore(local: UsageFolder, current: string, size: number): boolean {
  if (current === '' || size < control.debug.usageLogBytes / 2 || !local.move || !local.remove) return false;
  try {
    local.remove(olderFile);
    if (size > control.debug.usageLogBytes) local.remove(file);
    else local.move(file, olderFile);
    return true;
  } catch {
    return false; // the next run tries again
  }
}

export function usageLog(local: UsageFolder) {
  return {
    append(entry: UsageRun) {
      // Keep a torn tail (a write another process left half done) visible without gluing the next run to it.
      const tail = local.read(file) ?? '';
      const moved = rotateBefore(local, tail, Buffer.byteLength(tail) + Buffer.byteLength(encodedRun(entry)) + 1);
      const lead = !moved && tail && !tail.endsWith('\n') ? '\n' : '';
      local.append(file, lead + encodedRun(entry) + '\n');
    },
    async read(filter?: UsageFilter): Promise<UsageEntry[]> {
      // Each file is split on its own, so a torn last line of the older file never joins the first of the newer.
      const entries = [...entriesOf(local.read(olderFile) ?? '', true), ...entriesOf(local.read(file) ?? '', false)];
      return entries.filter((entry) => 'error' in entry || matchesUsage(entry, filter));
    },
  };
}
