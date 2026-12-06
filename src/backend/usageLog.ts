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
    .filter((raw) => raw !== '')
    .map((raw, index) => readEntry(raw, index, where));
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

/** Where a run goes, and what to do once it has been added. */
interface Placement { target: string; afterAdding?: () => void }

/**
 * Where the next run goes. Once the newest file would pass half the cap, or all the files would pass the cap, a
 * newer file is created exclusively, so of several processes that decide together exactly one succeeds and the others
 * add to its file. Only after the run is in the new file are the older files deleted: every file but the previous
 * one, which goes too when it and the new run together pass the cap. A deletion therefore never touches a
 * file anyone is still choosing to add to (the previous one, dropped only for a run that large, is the exception),
 * and a run that cannot be added deletes nothing. Nothing is rewritten. A folder that cannot create exclusively or
 * remove keeps one growing file.
 */
function placementFor(local: UsageFolder, run: string): Placement {
  const generations = generationsOf(local);
  const current = generations.at(-1) ?? 1;
  const cap = control.debug.usageLogBytes;
  const runSize = Buffer.byteLength(run);
  const size = sizeOf(local, current);
  const older = generations.slice(0, -1).reduce((sum, generation) => sum + sizeOf(local, generation), 0);
  const wanted = (size > 0 && size + runSize > cap / 2) || size + older + runSize > cap;
  if (!wanted || !local.createExclusive || !local.remove) return { target: nameOf(current) };
  try {
    local.createExclusive(nameOf(current + 1));
  } catch {
    return { target: nameOf(generationsOf(local).at(-1) ?? current) }; // another process rotated first
  }
  const through = size + runSize > cap ? current : current - 1;
  return { target: nameOf(current + 1), afterAdding: () => dropOlder(local, generations, through) };
}

/** Deletes every file numbered up to `through`; one that cannot be deleted is deleted by a later rotation. */
function dropOlder(local: UsageFolder, generations: number[], through: number): void {
  for (const generation of generations.filter((number) => number <= through)) {
    try {
      local.remove?.(nameOf(generation));
    } catch { /* a later rotation deletes it */ }
  }
}

/** Every file's lines, oldest first. A file deleted by a rotation after it was listed makes the listing start over. */
function readGenerations(local: UsageFolder): UsageEntry[] {
  for (let attempt = 0; ; attempt++) {
    const generations = generationsOf(local);
    const texts = generations.map((generation) => local.read(nameOf(generation)));
    if (texts.includes(null) && attempt < 3) continue;
    return generations.flatMap((generation, index) => {
      const where = generations.length > 1 && index < generations.length - 1 ? ` (${nameOf(generation)})` : '';
      return entriesOf(texts[index] ?? '', where);
    });
  }
}

export function usageLog(local: UsageFolder) {
  return {
    append(entry: UsageRun) {
      // A leading newline keeps a torn line another process left half done apart from this run.
      const text = `\n${encodedRun(entry)}\n`;
      const { target, afterAdding } = placementFor(local, text);
      local.append(target, text);
      afterAdding?.();
    },
    async read(filter?: UsageFilter): Promise<UsageEntry[]> {
      // Each file is split on its own, so a torn last line of one file never joins the first of the next.
      const entries = readGenerations(local);
      return entries.filter((entry) => 'error' in entry || matchesUsage(entry, filter));
    },
  };
}
