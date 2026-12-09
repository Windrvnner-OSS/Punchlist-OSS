import { z } from 'zod';
import { control } from '../control';
import type { UsageEntry, UsageFilter, UsageLine, UsageRun } from '../ports/usage';
import { numberedLog, type NumberedFolder } from './numberedLog';
import { expected } from '../domain/errors';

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
  } catch (error) { expected(error, SyntaxError); /* a damaged line does not cost the other lines in the file */ }
  return { line: index + 1, raw, error: `Damaged usage log line${where}` };
}

export function matchesUsage(entry: UsageRun, filter?: UsageFilter): boolean {
  return (!filter?.dealId || entry.dealId === filter.dealId)
    && (!filter?.since || Date.parse(entry.at) >= Date.parse(filter.since));
}

export function usageLog(local: NumberedFolder) {
  const files = numberedLog(local, 'usage', () => control.debug.usageLogBytes);
  return {
    append(entry: UsageRun) {
      // A leading newline keeps a torn line another process left half done apart from this run.
      files.append(`\n${encodedRun(entry)}\n`);
    },
    async read(filter?: UsageFilter): Promise<UsageEntry[]> {
      // Each file is split on its own, so a torn last line of one file never joins the first of the next.
      const entries = files.read().flatMap(({ name, text, where, unreadable }) =>
        unreadable === undefined ? entriesOf(text, where)
          : [{ line: 0, raw: '', error: `Unreadable usage log file ${name}: ${unreadable}` }]);
      return entries.filter((entry) => 'error' in entry || matchesUsage(entry, filter));
    },
  };
}
