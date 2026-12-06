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
]).transform((values): UsageLine => {
  const [kind, model, calls, docs, sent, received] = values;
  const [inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, unreported] =
    [values[6], values[7], values[8], values[9], values[10]];
  return {
    kind, model, calls, docs, sent, received, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, unreported,
  };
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

function readEntry(raw: string, index: number): UsageEntry {
  try {
    const result = runSchema.safeParse(JSON.parse(raw));
    if (result.success) return result.data;
  } catch { /* a damaged line does not cost the other lines in the file */ }
  return { line: index + 1, raw, error: 'Damaged usage log line' };
}

export function matchesUsage(entry: UsageRun, filter?: UsageFilter): boolean {
  return (!filter?.dealId || entry.dealId === filter.dealId)
    && (!filter?.since || Date.parse(entry.at) >= Date.parse(filter.since));
}

type UsageFolder = Pick<Folder, 'append' | 'read'> & Partial<Pick<Folder, 'move' | 'remove'>>;

/**
 * Before a run that would take the current file past half the cap, the current file becomes the older file and the
 * previous older file is deleted, so the two together never pass the cap. Nothing is rewritten, so a run another
 * process appends meanwhile is never lost. A folder that cannot move or remove files keeps one growing file.
 * Returns whether the current file was moved aside.
 */
function rotateBefore(local: UsageFolder, size: number): boolean {
  if (size === 0 || size < control.debug.usageLogBytes / 2 || !local.move || !local.remove) return false;
  try {
    local.remove(olderFile);
    local.move(file, olderFile);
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
      const moved = rotateBefore(local, Buffer.byteLength(tail) + Buffer.byteLength(encodedRun(entry)) + 1);
      const lead = !moved && tail && !tail.endsWith('\n') ? '\n' : '';
      local.append(file, lead + encodedRun(entry) + '\n');
    },
    async read(filter?: UsageFilter): Promise<UsageEntry[]> {
      // Each file is split on its own, so a torn last line of the older file never joins the first of the newer.
      const lines = [olderFile, file].flatMap((name) => wholeFileLines(local.read(name) ?? ''));
      return lines.map(readEntry).filter((entry) => 'error' in entry || matchesUsage(entry, filter));
    },
  };
}
