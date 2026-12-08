import { AsyncLocalStorage } from 'node:async_hooks';
import { control } from '../control';
import { errorChainText } from '../domain/result';
import type { UsageEntry, UsageFilter, UsageLine, UsageRun, UsageWriteFailure } from '../ports/usage';
import type { ModelService, TokenUse } from './service';
import { addToTally } from './usageCount';
import { matchesUsage, usageLog } from './usageLog';

/** Decision: token logging has one switch, `debug.usageLog`, on by default; off, runs are not written to the log. */
export function usageWhenOn(write: (entry: UsageRun) => void): (entry: UsageRun) => void {
  return (entry) => {
    if (control.debug.usageLog) write(entry);
  };
}

type Tally = Map<string, UsageLine>;
type Folder = Parameters<typeof usageLog>[0];

/**
 * What the model calls of one app cost: the tally since the app started, the tally of each run, and the log each
 * ended run is appended to. `logged` makes everything awaited inside it one run.
 */
export function usageRecorder(o: { local?: Folder; usage?: (entry: UsageRun) => void; clock: () => string }) {
  const total: Tally = new Map();
  const runs = new AsyncLocalStorage<Tally>();
  const unsaved: UsageWriteFailure[] = [];
  const readLog = o.local ? usageLog(o.local).read : async (): Promise<UsageEntry[]> => [];

  function save(run: string, dealId: string | undefined, tally: Tally): void {
    if (!tally.size || !o.usage) return;
    const calls = [...tally.values()].map((line) => ({ ...line }));
    const entry: UsageRun = { run, ...(dealId ? { dealId } : {}), at: o.clock(), calls };
    try {
      o.usage(entry);
    } catch (error) {
      // Keep paid calls visible without failing the work or counting a possibly written line twice.
      unsaved.push({ error: `Could not save usage log entry: ${errorChainText(error)}`, entry });
    }
  }

  return {
    /** One call to the model service, with the counts it reported (none: the call is `unreported`). */
    count(
      kind: string, input: Parameters<ModelService['complete']>[0], reply: string, use?: TokenUse, sentChars?: number,
    ): void {
      addToTally(total, kind, input, reply, use, sentChars);
      const run = runs.getStore();
      if (run) {
        addToTally(run, kind, input, reply, use, sentChars);
        return;
      }
      // Decision (#1739): a call that no entry wraps as a run is logged as a run of its own kind, never left out.
      const alone: Tally = new Map();
      addToTally(alone, kind, input, reply, use, sentChars);
      save(kind, undefined, alone);
    },
    /** Run something as one run for the usage log. */
    async logged<T>(run: string, dealId: string | undefined, go: () => Promise<T>): Promise<T> {
      const tally: Tally = new Map();
      try {
        return await runs.run(tally, go);
      } finally {
        save(run, dealId, tally);
      }
    },
    /** Run something that is not part of the run that started it (a description queued behind an answer). */
    outsideRun: <T>(go: () => T): T => runs.exit(go),
    /** every call since the app started, by what it was for and which model took it */
    totals: (): UsageLine[] => [...total.values()].map((line) => ({ ...line })),
    /** the log on this PC, and the runs that could not be written to it */
    async read(filter?: UsageFilter): Promise<UsageEntry[]> {
      const entries = await readLog(filter);
      return [...entries, ...unsaved.filter(({ entry }) => matchesUsage(entry, filter))];
    },
  };
}
