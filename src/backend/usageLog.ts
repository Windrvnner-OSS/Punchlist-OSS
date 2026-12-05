import { z } from 'zod';
import type { UsageEntry, UsageFilter, UsageRun } from '../ports/usage';
import type { Folder } from './logRepository';

const file = 'usage.jsonl';
const count = z.number().int().nonnegative();
const runSchema = z.object({
  run: z.string(), dealId: z.string().optional(), at: z.string().datetime({ offset: true }),
  calls: z.array(z.object({
    kind: z.string(), model: z.string(), calls: count, docs: count, sent: count, received: count,
    inputTokens: count, outputTokens: count, cacheReadTokens: count, cacheWriteTokens: count, unreported: count,
  })),
});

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

export function usageLog(local: Pick<Folder, 'append' | 'read'>) {
  let wholeEnd = false;
  return {
    append(entry: UsageRun) {
      // Keep a torn tail visible without gluing the next run to it.
      const tail = wholeEnd ? '' : local.read(file) ?? '';
      const lead = tail && !tail.endsWith('\n') ? '\n' : '';
      wholeEnd = false;
      local.append(file, lead + JSON.stringify(entry) + '\n');
      wholeEnd = true;
    },
    async read(filter?: UsageFilter): Promise<UsageEntry[]> {
      const lines = (local.read(file) ?? '').split('\n');
      if (lines.at(-1) === '') lines.pop();
      return lines.map(readEntry).filter((entry) => 'error' in entry || matchesUsage(entry, filter));
    },
  };
}
