import type { QaLog, Question, UnreadLogRow } from '../domain/model';
import { control } from '../control';
import { qaLogPath } from '../domain/qaLogPath';
import { errorText, fail, ok, type Result } from '../domain/result';
import type { LogWrite } from '../domain/logWrite';
import { sameContent } from '../domain/versions';
import { MoveQaLogFile, RecordQaLogExport } from './commands/qaLogs';
import { keptClashes, takeLogEdits, type KeptClash } from './qaLogCells';
import { settleKeptLogEdits, type WrittenTable } from './qaLogFile';
import type { LogLater } from '../ports/qaLogs';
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
      /** Rows where an edit kept aside and the log each changed a cell, with the log's value kept. */
      clashed: KeptClash[];
      /**
       * edits kept aside filed in the archive with some of their changes not in the log,
       * nor reported in `clashed`
       */
      unmerged: number;
      unread: UnreadLogRow[];
    }
  | LogLater
  | { status: 'canceled'; logChanged?: true };

/**
 * An export failure after the file was saved still reports how many retained edits were filed partly merged.
 */
type LogTakeUndo = { command: 'undo'; handle: string; count: number };
export type ExportResult = Result<ExportOutcome> & { unmerged?: number; stamp?: string; undo?: LogTakeUndo };
export const changedLog = { status: 'canceled', logChanged: true } as const;

// #1739: Guard queued commits with the revision of the checked log and merge baseline.
function logCommitRev(store: Store, dealId: string, log: QaLog): number | undefined {
  const deal = store.get().deals[dealId];
  return deal && sameContent(deal.qaLogs[0], log) ? deal.rev : undefined;
}

type SavedTable = Extract<WrittenTable, { status: 'written' }>;
export type SavedLogWrite = Pick<SavedTable, 'archive' | 'stamp' | 'file'> &
  Pick<LogWrite, 'added' | 'answered' | 'updated' | 'sent'>;

// #1739: Compare against our save on retry, but leave unapplied workbook edits pending.
function retryBaseline(held: LogWrite['sent'], plan: LogWrite): LogWrite['sent'] {
  const sent = { ...held, ...plan.sent };
  for (const [id, taken] of Object.entries(plan.taken)) {
    const row = { ...sent[id] };
    for (const field of Object.keys(taken)) {
      const previous = held[id]?.[field];
      if (previous === undefined) delete row[field];
      else row[field] = previous;
    }
    sent[id] = row;
  }
  return sent;
}

// #1739: A take can retry after the file was saved. Keep the write's archive, counts and baseline.
export function savedLogWrite(written: SavedTable, held: LogWrite['sent'], prior?: SavedLogWrite): SavedLogWrite {
  if (!written.archive && prior) return prior;
  return {
    archive: written.archive, stamp: written.stamp, file: written.file,
    sent: written.archive ? retryBaseline(held, written.plan) : held,
    added: written.plan.added + (prior?.added ?? 0),
    answered: written.plan.answered + (prior?.answered ?? 0),
    updated: written.plan.updated + (prior?.updated ?? 0),
  };
}

/** What an update wrote; `version` is carried only by one that keeps the last update's marks (RecordQaLogExport). */
type LogWritten = Omit<NonNullable<QaLog['last']>, 'version'> & { version?: string };

export function lastLogWrite(
  store: Store, log: QaLog, saved: SavedLogWrite, sent: LogWrite['sent'], changed: LogWrite['sent'],
  displaced: number, preserveMarks: boolean, unread: UnreadLogRow[],
): LogWritten {
  const { archive, stamp, added, answered, updated } = saved;
  const count = Object.keys(changed).length;
  // #1739: Refresh the baseline without resetting Changed marks or the time they were seen.
  if (!archive && !count && log.last) return { ...log.last, sent, stamp, unread };
  const marks = preserveMarks && !count && log.last
    ? { at: log.last.at, changed: log.last.changed, version: log.last.version }
    : { at: store.services.clock.now(), changed };
  return {
    ...marks, stamp, archive, by: store.get().user?.name ?? '', sent,
    wrote: { added, answered, updated, changed: count }, displaced, unread,
  };
}

/**
 * The workbook a .csv, .xls or .xlsb log was saved as becomes the deal's log. The workbook is on disk whatever
 * this returns, so a revision conflict is planned again. A log linked to another file or folder meanwhile is
 * `undefined`: the update is dropped like any other that finds its log changed (the next poll starts over), and the
 * workbook is left beside the original. Any other refusal names the workbook the update went to.
 */
async function moveToWorkbook(
  store: Store, dealId: string, log: QaLog, file: string,
): Promise<Result<QaLog | undefined>> {
  const input = { dealId, name: log.name, from: log.file, folder: log.folder, file };
  let moved = await store.dispatch(MoveQaLogFile, input, { quiet: true });
  for (let again = 1; again < control.limits.recordTries && !moved.ok && moved.error.kind === 'conflict'; again++) {
    moved = await store.dispatch(MoveQaLogFile, input, { quiet: true });
  }
  const linked = store.get().deals[dealId]?.qaLogs.find((candidate) => candidate.name === log.name);
  if (!moved.ok && linked && (linked.file !== log.file || linked.folder !== log.folder)) return ok(undefined);
  if (!moved.ok) return fail({ ...moved.error, message: `The update was saved as ${file}, but the deal still ` +
    `points to ${log.file}: ${errorText(moved.error)}` });
  return linked ? ok(linked) : fail({ kind: 'notFound', message: 'The deal’s Q&A log is gone' });
}

export async function finishLogWrite(
  store: Store, dealId: string, files: NonNullable<Store['services']['qaLogs']>, log: QaLog,
  qs: Question[], held: LogWrite['sent'], written: SavedTable, saved: SavedLogWrite,
): Promise<ExportResult & { retryTake?: true }> {
  const { plan, kept } = written;
  const clashed = keptClashes(written, qs);
  const asked = new Set(clashed.map(({ row }) => row));
  const settle = () => settleKeptLogEdits(files, log, kept, asked);
  const settleThen = async <E extends object>(result: E): Promise<E & { unmerged?: number }> => {
    const unmerged = await settle();
    return unmerged ? { ...result, unmerged } : result;
  };
  const moved = written.file ? await moveToWorkbook(store, dealId, log, written.file) : ok(log);
  // A move that failed leaves the deal on the CSV, so the retained edits stay pending, not settled into the workbook.
  if (!moved.ok) return moved;
  // The retained edits stay pending, so the next update merges them again.
  if (!moved.value) return ok(changedLog);
  const linked = moved.value;
  // what the log now holds of ours, for the next update; a question the log has no row for keeps what was sent before
  // #1739: Finish original-file bookkeeping even if the linked log changed while saving.
  const dealRev = logCommitRev(store, dealId, linked);
  if (dealRev === undefined) return settleThen(ok(changedLog));
  const now: Record<string, Record<string, string>> = { ...held, ...plan.sent };
  // Mark questions whose changes were taken from the log.
  const changed: LogWrite['sent'] = {};
  const took = await takeLogEdits(store, dealId, qs, written, dealRev, { held, now, changed });
  if (!took.ok) {
    if (took.error.kind === 'conflict') return { ...took, retryTake: true };
    return settleThen(took);
  }
  const undo = took.value;
  const recordRev = logCommitRev(store, dealId, linked);
  if (recordRev === undefined) return settleThen(ok(changedLog));
  const { archive, stamp, added, answered, updated } = saved;
  const last = lastLogWrite(store, linked, saved, now, changed, undo?.count ?? 0, !written.archive, plan.unread);
  if (!sameContent(linked.last, last)) {
    const rec = await store.dispatch(RecordQaLogExport, { dealId, name: linked.name, last, dealRev: recordRev },
      { quiet: true });
    if (!rec.ok) return settleThen({ ...rec, undo });
  }
  const unmerged = await settle();
  return { ...ok({
    status: 'written' as const, path: qaLogPath(linked), archive, added, answered, updated,
    changed: Object.keys(changed).length, clashed, unmerged, unread: plan.unread,
  }), stamp, undo };
}
