import { matchesQaLogPick } from './qaLogVersion';
import type { QaLog, Question } from '../domain/model';
import { qaLogPath } from '../domain/qaLogPath';
import { ok, type Result } from '../domain/result';
import type { LogWrite } from '../domain/logWrite';
import { sameContent } from '../domain/versions';
import { RecordQaLogExport } from './commands/qaLogs';
import { includeLateLogPicks, keptClashes, takeLogEdits } from './qaLogCells';
import { settleKeptLogEdits, type WrittenTable } from './qaLogFile';
import { dealQuestions } from './state';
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
      /** questions in two versions */
      kept: number[];
      keptText: Record<string, Record<string, string>>;
      /**
       * questions where an edit kept aside and the log each changed a cell, the log's value kept,
       * and not in two versions
       */
      clashed: number[];
      /**
       * edits kept aside filed in the archive with some of their changes not in the log,
       * nor reported in `kept` or `clashed`
       */
      unmerged: number;
      created?: true;
    }
  | { status: 'later'; by?: string }
  | { status: 'canceled'; logChanged?: true };

/**
 * An export failure after the file was saved still reports how many retained edits were filed partly merged.
 */
export type ExportResult = Result<ExportOutcome> & { unmerged?: number };
export const changedLog = { status: 'canceled', logChanged: true } as const;

// #1739: Guard queued commits with the revision of the checked log and merge baseline.
function logCommitRev(store: Store, dealId: string, log: QaLog): number | undefined {
  const deal = store.get().deals[dealId];
  return deal && sameContent(deal.qaLogs[0], log) ? deal.rev : undefined;
}

export async function finishLogWrite(
  store: Store, dealId: string, files: NonNullable<Store['services']['qaLogs']>, log: QaLog,
  qs: Question[], held: LogWrite['sent'], written: Extract<WrittenTable, { status: 'written' }>, created: boolean,
): Promise<ExportResult> {
  const { plan, kept, archive } = written;
  const sent = new Map(Object.entries(held));
  const chosen = new Set(qs.filter((q) => q.logPick && matchesQaLogPick(log.last, q)).map((q) => q.id));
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
  // Mark questions with cells changed only in the log. Cells the app cannot take stay in two versions.
  const keptText = { ...plan.keptText };
  const changed: LogWrite['sent'] = {};
  if (Object.keys(plan.taken).length) {
    const took = await takeLogEdits(store, dealId, qs, plan.taken, dealRev, { held, now, kept: keptText, changed });
    if (!took.ok) return settleThen(took);
  }
  includeLateLogPicks(dealQuestions(store.get(), dealId), chosen, log.last, now, keptText);
  // the cells the update left as the log has them are in two versions until a person chooses (Resolve); this update's
  // reading replaces the last one's, so a cell settled in the file since is no longer listed
  const last = { archive, at: store.services.clock.now(), by: store.get().user?.name ?? '',
    sent: now, kept: keptText, changed };
  const recordRev = logCommitRev(store, dealId, log);
  if (recordRev === undefined) return settleThen(ok(changedLog));
  const rec = await store.dispatch(RecordQaLogExport, { dealId, name: log.name, last, dealRev: recordRev },
    { quiet: true });
  if (!rec.ok) return settleThen(rec);
  const unmerged = await settle();
  const versions = dealQuestions(store.get(), dealId).filter((q) => keptText[q.id]).map((q) => q.n);
  // Report a clash as kept in the file unless the question already has two versions.
  const clashed = clash.filter((n) => !versions.includes(n));
  const { added, answered, updated } = plan;
  return ok({
    status: 'written', path: qaLogPath(log), archive, added, answered, updated, changed: Object.keys(changed).length,
    kept: versions, keptText, clashed, unmerged, ...(created ? { created: true as const } : {}),
  });
}
