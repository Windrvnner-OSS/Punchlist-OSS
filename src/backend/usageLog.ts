import { z } from 'zod';
import { control } from '../control';
import type { UsageEntry, UsageFilter, UsageLine, UsageRun } from '../ports/usage';
import type { Folder } from './logRepository';

/** The log is numbered files; the highest number is the one runs are added to (Decision: drop the oldest). */
const generationFile = /^usage\.(\d+)\.jsonl$/;
const nameOf = (generation: number) => `usage.${generation}.jsonl`;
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

/** Each line of one file, with its number in that file; a damaged one names its file when more than one is read. */
function entriesOf(text: string, where: string): UsageEntry[] {
  return wholeFileLines(text)
    .map((raw, index) => ({ raw, index }))
    .filter(({ raw }) => raw !== '')
    .map(({ raw, index }) => readEntry(raw, index, where));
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

type UsageFolder = Pick<Folder, 'append' | 'read' | 'list' | 'size'>
  & Partial<Pick<Folder, 'remove'>> & { createExclusive?(name: string): void };

function generationsOf(local: UsageFolder): number[] {
  const numbers = local.list().flatMap((name) => {
    const match = generationFile.exec(name);
    return match ? [Number(match[1])] : [];
  });
  return numbers.sort((first, second) => first - second);
}

const sizeOf = (local: UsageFolder, generation: number) => Math.max(0, local.size(nameOf(generation)));

/**
 * Where the next run goes. Once the newest file would pass half the cap, or the two newest would pass the cap, a
 * newer file is created exclusively, so of several processes that decide together exactly one succeeds and the others
 * add to its file; only then are the files two or more generations behind deleted (and the previous one too when the
 * new run alone would take the two past the cap). A deletion therefore never touches a file that anyone still adds
 * to, and nothing is rewritten. A folder that cannot create exclusively or remove keeps one growing file.
 */
function targetFor(local: UsageFolder, run: string): string {
  const generations = generationsOf(local);
  const current = generations.at(-1) ?? 1;
  const cap = control.debug.usageLogBytes;
  const runSize = Buffer.byteLength(run);
  const size = sizeOf(local, current);
  const both = size + sizeOf(local, current - 1) + runSize;
  const wanted = (size > 0 && size + runSize > cap / 2) || both > cap;
  if (!wanted || !local.createExclusive || !local.remove) return nameOf(current);
  try {
    local.createExclusive(nameOf(current + 1));
  } catch {
    return nameOf(generationsOf(local).at(-1) ?? current); // another process rotated first, or the next run tries
  }
  dropOlder(local, generations, size + runSize > cap ? current : current - 1);
  return nameOf(current + 1);
}

/** Deletes every file numbered up to `through`; one that cannot be deleted is deleted by a later rotation. */
function dropOlder(local: UsageFolder, generations: number[], through: number): void {
  for (const generation of generations.filter((number) => number <= through)) {
    try {
      local.remove?.(nameOf(generation));
    } catch { /* a later rotation deletes it */ }
  }
}

export function usageLog(local: UsageFolder) {
  return {
    append(entry: UsageRun) {
      // A leading newline keeps a torn line another process left half done apart from this run.
      const text = `\n${encodedRun(entry)}\n`;
      local.append(targetFor(local, text), text);
    },
    async read(filter?: UsageFilter): Promise<UsageEntry[]> {
      // Each file is split on its own, so a torn last line of one file never joins the first of the next.
      const generations = generationsOf(local);
      const entries = generations.flatMap((generation, index) => {
        const where = generations.length > 1 && index < generations.length - 1 ? ` (${nameOf(generation)})` : '';
        return entriesOf(local.read(nameOf(generation)) ?? '', where);
      });
      return entries.filter((entry) => 'error' in entry || matchesUsage(entry, filter));
    },
  };
}
