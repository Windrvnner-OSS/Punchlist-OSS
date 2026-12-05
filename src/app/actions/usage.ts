import { z } from 'zod';
import { ok } from '../../domain/result';
import type { UsageEntry, UsageLine } from '../../ports/usage';
import { defineAction } from '../action';
import { settled } from '../settled';
import { dealField, resolveDeal } from './reads';

const sinceField = z.string().refine(
  (value) => z.iso.date().safeParse(value).success || z.iso.datetime({ offset: true }).safeParse(value).success,
  'Use an ISO date or date-time with a time zone',
).describe('Include runs ending on or after this ISO date or date-time');

const empty = () => ({
  calls: 0, docs: 0, sent: 0, received: 0, inputTokens: 0, outputTokens: 0,
  cacheReadTokens: 0, cacheWriteTokens: 0, unreported: 0,
}) satisfies Omit<UsageLine, 'kind' | 'model'>;
type Counts = ReturnType<typeof empty>;

function add(groups: Map<string, Counts>, key: string, line: UsageLine) {
  const counts = groups.get(key) ?? empty();
  for (const field of Object.keys(counts) as (keyof Counts)[]) counts[field] += line[field];
  groups.set(key, counts);
}

function summarize(entries: UsageEntry[]) {
  const byModel = new Map<string, Counts>();
  const byKind = new Map<string, Counts>();
  const byRun = new Map<string, Counts>();
  for (const entry of entries) {
    if ('error' in entry) continue;
    for (const line of entry.calls) {
      add(byModel, line.model, line);
      add(byKind, line.kind, line);
      add(byRun, entry.run, line);
    }
  }
  return {
    entries, byModel: Object.fromEntries(byModel), byKind: Object.fromEntries(byKind),
    byRun: Object.fromEntries(byRun),
  };
}

export const Usage = defineAction({
  name: 'Usage',
  description: 'Read this PC’s model usage log and totals by model, call kind and run',
  confirms: false,
  input: z.object({ dealId: dealField.optional(), since: sinceField.optional() }),
  async run(store, input) {
    const deal = input.dealId === undefined ? undefined : resolveDeal(store, input.dealId);
    if (deal && !deal.ok) return deal;
    return settled(async () => ok(summarize(await store.services.ai.usageLog({
      dealId: deal?.value.id, since: input.since,
    }))));
  },
});
