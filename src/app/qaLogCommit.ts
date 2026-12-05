import type { QaLog, Question } from '../domain/model';
import { qaLogPath } from '../domain/qaLogPath';
import { ok, type Result } from '../domain/result';
import type { LogWrite } from '../domain/logWrite';
import { sameContent } from '../domain/versions';
import { RecordQaLogExport } from './commands/qaLogs';
import { keptClashes, takeLogEdits } from './qaLogCells';
import { settleKeptLogEdits, type WrittenTable } from './qaLogFile';
import type { Store } from './store';

export type ExportOutcome =
  | {
      status: 'written';
      path: string;
      archive: string;
      added: number;
      answered: number;
      updated: number;
      /** questions that took in cells changed in the log */
      changed: number;
      /**
       * questions where an edit kept aside and the log each changed a cell, with the log's value kept
       */
      clashed: number[];
      /**
       * edits kept aside filed in the archive with some of their changes not in the log,
       * nor reported in `clashed`
       */
      unmerged: number;
    }
  | { status: 'later'; by?: string }
  | { status: 'canceled'; logChanged?: true };

/**
 * An export failure after the file was saved still reports how many retained edits were filed partly merged.
 */
export type ExportResult = Result<ExportOutcome> & { unmerged?: number; stamp?: string };
export const changedLog = { status: 'canceled', logChanged: true } as const;

// #1739: Guard queued commits with the revision of the checked log and merge baseline.
function logCommitRev(store: Store, dealId: string, log: QaLog): number | undefined {
  const deal = store.get().deals[dealId];
  return deal && sameContent(deal.qaLogs[0], log) ? deal.rev : undefined;
}

export async function finishLogWrite(
  store: Store, dealId: string, files: NonNullable<Store['services']['qaLogs']>, log: QaLog,
  qs: Question[], held: LogWrite['sent'], written: Extract<WrittenTable, { status: 'written' }>,
): Promise<ExportResult & { retryTake?: true }> {
  const { plan, kept, archive, stamp } = written;
  const sent = new Map(Object.entries(held));
  const { asked, clash } = keptClashes(written, qs, sent);
  const settle = () => settleKeptLogEdits(files, log, kept, asked);
  const settleThen = async <E extends object>(result: E): Promise<E & { unmerged?: number }> => {
    const unmerged = await settle();
    return unmerged ? { ...result, unmerged } : result;
  };
  // what the log now holds of ours, for the next update; a question the log has no row for keeps what was sent before
  // #1739: Finish original-file bookkeeping even if the linked log changed while saving.
  const dealRev = logCommitRev(store, dealId, log);
  if (dealRev === undefined) return settleThen(ok(changedLog));
  const now: Record<string, Record<string, string>> = { ...held, ...plan.sent };
  // Mark questions whose changes were taken from the log.
  const changed: LogWrite['sent'] = {};
  if (Object.keys(plan.taken).length) {
    const took = await takeLogEdits(store, dealId, qs, plan, dealRev, { held, now, changed });
    if (!took.ok) {
      if (took.error.kind === 'conflict') return { ...took, retryTake: true };
      return settleThen(took);
    }
  }
  const recordRev = logCommitRev(store, dealId, log);
  if (recordRev === undefined) return settleThen(ok(changedLog));
  // #1739: A no-op never replaces the previous update or clears its Changed marks.
  const { added, answered, updated } = plan;
  const wrote = { added, answered, updated, changed: Object.keys(changed).length };
  if (archive || wrote.changed) {
    const last = { stamp, archive, at: store.services.clock.now(), by: store.get().user?.name ?? '',
      sent: now, changed, wrote, displaced: Object.keys(plan.displaced).length };
    const rec = await store.dispatch(RecordQaLogExport, { dealId, name: log.name, last, dealRev: recordRev },
      { quiet: true });
    if (!rec.ok) return settleThen(rec);
  }
  const unmerged = await settle();
  const clashed = clash;
  return { ...ok({
    status: 'written' as const, path: qaLogPath(log), archive, added, answered, updated,
    changed: Object.keys(changed).length, clashed, unmerged,
  }), stamp };
}
