/**
 * A deal's Q&A log: one consolidated log per deal, every party's questions in it, "Submitted by"
 * saying whose each is. The log is the team's own file on their NAS or drive, which people edit with or without the app;
 * the app records its location and mapped headers. The first writable spreadsheet can become the deal’s log. A later
 * lender's list only adds and updates questions. An update reads the log as it is now and writes into it what the app
 * holds (logWrite) and archives the version it replaces. The host watches linked logs for updates. Replying to one
 * party exports the questions filtered by Submitted by and does not write into their file.
 */
import { control } from '../control';
import {
  changedLog, finishLogWrite, savedLogWrite, type ExportOutcome, type ExportResult, type SavedLogWrite,
} from './qaLogCommit';
import { reportFailureToCaller, resumeQaImportStep, type QaStepAdmission } from './qaImportJournal';
import { settled } from './settled';
import { loadedDeal } from './actions/loadedDeal';
import { savePreferenceChange } from './localSettings';
import type { LogLater } from '../ports/qaLogs';
import type { Store } from './store';
import { sameContent } from '../domain/versions';
import type { Deal, QaLog } from '../domain/model';
import { dealQuestions, dealTwin, qaChanged } from './state';
import { logHolds } from '../domain/logWrite';
import {
  KeepQaLog, RecordQaLogExport, fileTaken,
} from './commands/qaLogs';
import { CSV_SHEET, isWritableLogName } from '../domain/sheets';
import { qaLogFolderKey, qaLogPath, qaLogPlace, sameLogFile } from '../domain/qaLogPath';
import { questionsSheet, suggestMapping, type Mapping } from '../domain/importExport';
import { errorText, ok, fail, rejected, type Failure, type Result } from '../domain/result';
import { logHeaders } from '../domain/qaLogLayout';
import { fileOwnedByOther } from './commands/qaLogs';
import { readLinkedLog, writeLinkedLog, type PlaceKept } from './qaLogFile';

/** a log's name: its file's name without the extension */
export const logName = (file: string) => {
  const name = file.replace(/\.[^.]+$/, '');
  return name.trim() ? name : 'Q&A log';
};

/** the deal's log, if it has one */
export const logOf = (store: Store, dealId: string): QaLog | undefined => store.get().deals[dealId]?.qaLogs[0];

/** Mark the selected questions’ current log updates seen and forget marks from older updates. */
export function markQaLogSeen(store: Store, questionIds: readonly string[]): Result<void> {
  const state = store.get();
  const updateOf = (id: string) => state.deals[state.questions[id]?.dealId]?.qaLogs[0]?.last?.version;
  const marks = new Map<string, string>();
  for (const id of questionIds) {
    const question = state.questions[id];
    const version = updateOf(id);
    if (version !== undefined && question && qaChanged(state, question).length) marks.set(id, version);
  }
  if (!marks.size) return ok(undefined);
  const stale = Object.entries(state.prefs.qaSeen).filter(([id, when]) => updateOf(id) !== when);
  return savePreferenceChange(store, ({ qaSeen }) => {
    const next = { ...qaSeen };
    for (const [id, when] of stale) {
      if (next[id] === when) delete next[id];
    }
    for (const [id, version] of marks) next[id] = version;
    return { qaSeen: next };
  });
}

/**
 * What an imported file can be to the deal's log, by where the file is (`path` on this PC):
 * 'same' when it is the deal's log already, 'new' when the deal has none and this file could be it, null otherwise.
 * A file in one of the deal's own document folders (the data room) is a document, never the log the app writes into.
 */
export function logChoice(store: Store, dealId: string, path: string | null): 'same' | 'new' | null {
  const at = path ? qaLogPlace(path) : null;
  if (!store.services.qaLogs || !at || !isWritableLogName(at.file)) return null;
  const folder = qaLogFolderKey(at.folder);
  const had = logOf(store, dealId);
  if (had) return sameLogFile(had, at) ? 'same' : null;
  const inside = ({ path }: { path: string }) => {
    const parent = qaLogFolderKey(path);
    return folder === parent || folder.startsWith(parent + '\\');
  };
  return store.get().deals[dealId]?.folders.some(inside) ? null : 'new';
}

/** One file is one deal's Q&A log: why `path` can't be imported into this deal, or null when it can (#38) */
export function logTakenBy(store: Store, dealId: string, path: string | null): string | null {
  const at = path ? qaLogPlace(path) : null;
  return at ? fileTaken(store.get(), dealId, at.file, at.folder, 'Choose another file') : null;
}

/**
 * After an import, keep the chosen log and record its cells through their own journal entries (#270).
 * The import has its own notice and Undo.
 */
export async function keepImportedLog(
  store: Store, dealId: string,
  t: {
    path: string | null; sheet: string; headerRow: number; columns: string[]; cols?: number[];
    mapping: Mapping; make: boolean; rows: string[][];
  },
  key?: string,
  admit?: QaStepAdmission,
): Promise<Result<void>> {
  if (!t.path) return ok(undefined);
  const opts = { ...reportFailureToCaller, quiet: true, idempotencyKey: key, admit };
  const kept = await resumeQaImportStep(store, key, KeepQaLog.name, async () => {
    const choice = logChoice(store, dealId, t.path);
    if (!choice || (choice === 'new' && !t.make)) return ok(undefined);
    const at = qaLogPlace(t.path!)!;
    const { sheet, headerRow, mapping } = t;
    const name = logOf(store, dealId)?.name ?? logName(at.file);
    const log = {
      name, file: at.file, folder: at.folder, sheet, headerRow, mapping, headers: logHeaders(t),
    };
    return store.dispatch(KeepQaLog, { dealId, log }, opts);
  }, admit);
  if (!kept.ok) return kept;
  return resumeQaImportStep(store, key, RecordQaLogExport.name, async () => {
    const state = store.get();
    const deal = state.deals[dealId];
    const log = deal?.qaLogs[0];
    if (!log || logChoice(store, dealId, t.path) !== 'same') return ok(undefined);
    const questions = dealQuestions(state, dealId);
    const holds = logHolds({ rows: t.rows }, t.mapping, questions);
    const previous = log.last?.sent ?? {};
    const savedCells = Object.entries(holds).map(([id, cells]) => [id, { ...previous[id], ...cells }]);
    const sent = { ...previous, ...Object.fromEntries(savedCells) };
    const last = {
      ...(log.last ?? { archive: '', at: store.services.clock.now(), by: store.get().user?.name ?? '', changed: {} }),
      sent,
    };
    const source = key ? {
      dealRev: deal.rev, questions: Object.fromEntries(questions.map(({ id, rev }) => [id, rev])),
    } : undefined;
    return store.dispatch(RecordQaLogExport, { dealId, name: log.name, last, source }, opts);
  }, admit);
}

/** Create the first log in the typed folder and keep its association with Undo. */
export function startLog(store: Store, dealId: string, folder: string) {
  return runLogUpdate(store, dealId, fail(rejected('Q&A log is being updated')),
    () => createQaLog(store, dealId, folder));
}

async function createQaLog(store: Store, dealId: string, folder: string) {
  const files = store.services.qaLogs;
  if (!files?.create) return fail(rejected('Q&A log creation is unavailable'));
  const loaded = await loadedDeal(store, dealId);
  if (!loaded.ok) return loaded;
  const deal = store.get().deals[dealId];
  if (logOf(store, dealId)) return fail(rejected('This deal already has a Q&A log'));
  const name = newLogName(store, deal);
  const questions = dealQuestions(store.get(), dealId);
  const grid = questionsSheet(questions);
  const workbook = await settled(() => store.services.sheets.write('Q&A log', grid));
  if (!workbook.ok) return workbook;
  const { ext, bytes } = workbook.value;
  const file = `${name}.${ext}`;
  if (!logChoice(store, dealId, qaLogPath({ folder, file }))) {
    return fail(rejected('This folder cannot hold the deal’s Q&A log'));
  }
  const taken = fileTaken(store.get(), dealId, file, folder);
  if (taken) return fail(rejected(taken));
  const made = await settled(() => files.create!({ folder, file, bytes }));
  if (!made.ok) return made;
  const columns = grid[0].map(String);
  const log = {
    name, file: made.value.file, folder, sheet: ext === 'csv' ? CSV_SHEET : 'Q&A log', headerRow: 1,
    mapping: suggestMapping(columns), headers: logHeaders({ columns }),
  };
  const rows = grid.slice(1).map((row) => row.map(String));
  const created = {
    at: store.services.clock.now(), by: store.get().user?.name ?? '', archive: '',
    // The stamp comes with the write itself, so the watcher's first poll sees an unchanged file (as `save` does).
    stamp: made.value.stamp,
    sent: logHolds({ rows }, log.mapping, questions), changed: {},
    wrote: { added: questions.length, answered: 0, updated: 0, changed: 0 }, displaced: 0,
  };
  return store.dispatch(KeepQaLog, { dealId, log, created }, { quiet: true });
}

function newLogName(store: Store, deal: Deal) {
  // Deals with the same name include the detail that distinguishes them (#38).
  const twin = dealTwin(store.get(), deal, true).replace(/[\\/:*?"<>|]/g, ' ');
  return `${deal.name}${twin ? ` (${twin})` : ''} Q&A log`;
}

/** `moved` is set when the update saved a .csv, .xls or .xlsb log as a workbook: the deal's log is now that workbook */
type WriteResult = ExportResult & { retryLink?: QaLog; retainedRetryAfter?: number; moved?: true };

export function sameLogLink(current: QaLog | undefined, captured: QaLog): boolean {
  if (!current) return false;
  const { last: _currentLast, ...currentLink } = current;
  const { last: _capturedLast, ...capturedLink } = captured;
  return sameContent(currentLink, capturedLink);
}

/** A log file, folder or workbook call that rejects is a failed result with its own text (#1643). */
async function writeQaLogSettled(
  store: Store, dealId: string, place: PlaceKept | undefined, linked: QaLog | undefined,
): Promise<WriteResult> {
  try {
    return await writeQaLog(store, dealId, place, linked);
  } catch (error) {
    return fail({ kind: 'failed', message: errorText(error), cause: error });
  }
}

async function writeQaLog(
  store: Store, dealId: string, place: PlaceKept | undefined, linked: QaLog | undefined,
): Promise<WriteResult> {
  const files = store.services.qaLogs;
  if (!files) return fail(rejected('Q&A log updates are unavailable'));
  const loaded = await loadedDeal(store, dealId);
  if (!loaded.ok) return loaded;
  if (!linked) return fail({ kind: 'notFound', message: 'This deal has no Q&A log yet' });
  // Read a fresh baseline on each retry, including any export recorded while the workbook was busy.
  const log = logOf(store, dealId);
  if (!log || !sameLogLink(log, linked)) return ok(changedLog);
  // #742: a file two deals came to share is written only by the one that keeps it
  const owned = fileOwnedByOther(store.get(), dealId, log);
  if (owned) return fail(rejected(owned));
  return writeLogFile(store, dealId, place, files, log, control.limits.recordTries);
}

async function writeLogFile(
  store: Store, dealId: string, place: PlaceKept | undefined,
  files: NonNullable<Store['services']['qaLogs']>, log: QaLog, tries: number, prior?: SavedLogWrite,
): Promise<WriteResult> {
  const read = await readLinkedLog(files, log, true);
  if (!read.ok) return read;
  const qs = dealQuestions(store.get(), dealId);
  const held = prior?.sent ?? log.last?.sent ?? {};
  const sent = new Map(Object.entries(held));
  const current = () => sameContent(logOf(store, dealId), log);
  const written = await writeLinkedLog(files, log, read.value, qs, sent, place, current);
  const { stamp, retainedRetryAfter } = read.value.table;
  if (!written.ok) return { ...written, stamp, retainedRetryAfter };
  // #1739: A busy save retries the association it used, including one created by this update.
  if (written.value.status === 'later') return { ...ok(written.value), retryLink: log, stamp, retainedRetryAfter };
  if (written.value.status === 'canceled') return { ...ok(current() ? written.value : changedLog), stamp };
  const saved = savedLogWrite(written.value, held, prior);
  const finished = await finishLogWrite(store, dealId, files, log, qs, held, written.value, saved)
    .catch((error: unknown): WriteResult & { retryTake?: true } =>
      ({ ...fail({ kind: 'failed', message: errorText(error), cause: error }), stamp: saved.stamp }));
  const moved = written.value.file ? { moved: true as const } : {};
  const next = retryTarget(store, dealId, log, written.value.file, current);
  if (!finished.ok && finished.retryTake && tries > 1 && next && !store.quiescing) {
    const again = await writeLogFile(store, dealId, place, files, next, tries - 1, saved.archive ? saved : undefined);
    return { ...again, ...moved };
  }
  return { ...finished, stamp: finished.stamp ?? saved.stamp, retainedRetryAfter, ...moved };
}

/**
 * The log a retried take runs against: the one just written to. A .csv, .xls or .xlsb log saved as a workbook
 * (`file`) is retried on the workbook, so it is never saved a second time.
 */
function retryTarget(store: Store, dealId: string, log: QaLog, file: string | undefined, current: () => boolean) {
  if (file) return logOf(store, dealId);
  return current() ? log : undefined;
}

type WrittenLog = Extract<ExportOutcome, { status: 'written' }>;
type UpdateCounts = Pick<WrittenLog, 'added' | 'answered' | 'updated' | 'changed' | 'unmerged'> & { unread: number };

export type QaLogStatusData =
  | { kind: 'busy' }
  | { kind: 'canceled'; unmerged?: number; logChanged?: true }
  | { kind: 'failed'; error: Failure; unmerged: number }
  | { kind: 'retrying'; by?: string; reason: LogLater['reason'] }
  | { kind: 'retryLimit'; minutes: number }
  | { kind: 'updated'; path: string; counts: UpdateCounts; clashed: number; unread: WrittenLog['unread'] };

type UpdateOptions = { place?: PlaceKept; observedStamp?: string; retainedFollowUp?: boolean };
type WaitingUpdate = { cancel: () => void; linked: QaLog; tries: number };
type LogStatus = Pick<ExportResult, 'undo' | 'stamp'> & {
  linked: QaLog;
  outcome: QaLogStatusData;
  lastStamp?: string;
  retainedRetryAt?: number;
};
type LogUpdates = {
  running: Map<string, Promise<void>>;
  waiting: Map<string, WaitingUpdate>;
  status: Map<string, LogStatus>;
};
const logUpdates = new WeakMap<Store, LogUpdates>();

export function qaLogStatus(store: Store, dealId: string) {
  const updates = logUpdates.get(store);
  const status = updates?.status.get(dealId);
  const log = logOf(store, dealId);
  const current = status && sameLogLink(log, status.linked) ? status : undefined;
  const stamp = current?.lastStamp === log?.last?.stamp ? current?.stamp : undefined;
  return {
    running: updates?.running.has(dealId) ?? false, outcome: current?.outcome, stamp, undo: current?.undo,
    retainedRetryAt: current?.retainedRetryAt,
  };
}

async function runLogUpdate<T>(store: Store, dealId: string, busy: T, run: (updates: LogUpdates) => Promise<T>) {
  let updates = logUpdates.get(store);
  if (!updates) {
    updates = { running: new Map(), waiting: new Map(), status: new Map() };
    logUpdates.set(store, updates);
  }
  if (updates.running.has(dealId)) return busy;
  let finished!: () => void;
  updates.running.set(dealId, new Promise((resolve) => { finished = resolve; }));
  try {
    return await store.track(run(updates));
  } finally {
    updates.running.delete(dealId);
    finished();
  }
}

function writtenOutcome(written: WrittenLog): QaLogStatusData {
  const { path, unmerged, changed, added, answered, updated, clashed, unread } = written;
  return {
    kind: 'updated', path, counts: { unmerged, changed, added, answered, updated, unread: unread.length },
    clashed: clashed.length, unread,
  };
}

/** Update now, then retry a busy file every `timings.logRetryEvery`, `limits.logRetries` times. */
export function updateQaLog(store: Store, dealId: string, options: UpdateOptions = {}): Promise<QaLogStatusData> {
  return attemptQaLog(store, dealId, options, false);
}

function waitForLog(store: Store, dealId: string, options: UpdateOptions,
  updates: LogUpdates, linked: QaLog, tries: number, later: LogLater): QaLogStatusData {
  if (store.quiescing) return { kind: 'canceled' };
  if (!sameLogLink(logOf(store, dealId), linked)) return { kind: 'canceled', logChanged: true };
  const { logRetries } = control.limits;
  const { logRetryEvery } = control.timings;
  const minutes = Math.max(1, Math.round(logRetryEvery * logRetries / 60_000));
  if (tries >= logRetries) return { kind: 'retryLimit', minutes };
  const queued: WaitingUpdate = {
    cancel: store.after(logRetryEvery, () => retryWhenIdle(store, dealId, options, updates, queued)),
    linked,
    tries: tries + 1,
  };
  updates.waiting.set(dealId, queued);
  const by = later.reason === 'busy' && later.by ? { by: later.by } : {};
  return { kind: 'retrying', reason: later.reason, ...by };
}

/** If an export is still writing when a retry is due, wait for it without changing the retry association. */
async function retryWhenIdle(store: Store, dealId: string, options: UpdateOptions,
  updates: LogUpdates, queued: WaitingUpdate) {
  while (!store.quiescing && updates.waiting.get(dealId) === queued) {
    const running = updates.running.get(dealId);
    if (!running) {
      await attemptQaLog(store, dealId, options, true, queued.linked);
      return;
    }
    await running;
  }
}

async function attemptQaLog(
  store: Store, dealId: string, options: UpdateOptions, automatic: boolean, original?: QaLog,
) {
  return runLogUpdate<QaLogStatusData>(store, dealId, { kind: 'busy' }, async (updates) => {
    const stale = original && !sameLogLink(logOf(store, dealId), original);
    const queued = replaceWaitingUpdate(updates, dealId, original, stale);
    const linked = original ?? logOf(store, dealId);
    const seen = stale ? undefined
      : await observedLogStamp(store, linked, automatic ? undefined : options.observedStamp);
    const result = await writeUpdate(store, dealId, options.place, linked, stale);
    const outcome = updateOutcome(store, dealId, options, updates, result, automatic ? queued?.tries ?? 0 : 0);
    if (!stale) {
      const association = result.moved ? logOf(store, dealId) : linked ?? result.retryLink ?? logOf(store, dealId);
      const retainedRetryAt = !options.retainedFollowUp && result.retainedRetryAfter !== undefined
        ? Date.now() + result.retainedRetryAfter : undefined;
      const status = { stamp: result.stamp ?? seen, undo: result.undo, retainedRetryAt };
      recordLogOutcome(store, dealId, updates, association, outcome, status);
    }
    return outcome;
  });
}

function replaceWaitingUpdate(updates: LogUpdates, dealId: string, original?: QaLog, stale?: boolean) {
  const queued = updates.waiting.get(dealId);
  // #1739: An attempt for an old association cannot replace the new one's queued work.
  if (queued && (!stale || queued.linked === original)) {
    queued.cancel();
    updates.waiting.delete(dealId);
  }
  return queued;
}

function recordLogOutcome(
  store: Store, dealId: string, updates: LogUpdates, linked: QaLog | undefined,
  outcome: QaLogStatusData, { stamp, undo, retainedRetryAt }: Pick<LogStatus, 'stamp' | 'undo' | 'retainedRetryAt'>,
) {
  const current = logOf(store, dealId);
  if (!linked || !sameLogLink(current, linked)) return;
  updates.status.set(dealId, {
    linked, outcome, undo, retainedRetryAt,
    stamp: stamp ?? qaLogStatus(store, dealId).stamp, lastStamp: current?.last?.stamp,
  });
}

// A read can fail before returning a stamp. Use the bytes observed before that attempt (#1739).
async function observedLogStamp(store: Store, log: QaLog | undefined, observed?: string) {
  const files = store.services.qaLogs;
  if (observed !== undefined || !files || !log || store.quiescing) return observed;
  const stamp = await settled(() => files.stamp({ folder: log.folder, file: log.file }));
  return stamp.ok ? stamp.value : undefined;
}

function writeUpdate(store: Store, dealId: string, place: PlaceKept | undefined, linked: QaLog | undefined,
  stale: boolean | undefined): Promise<WriteResult> {
  if (stale) return Promise.resolve(ok(changedLog));
  if (store.quiescing) return Promise.resolve(ok({ status: 'canceled' }));
  return writeQaLogSettled(store, dealId, place, linked);
}

function updateOutcome(
  store: Store, dealId: string, options: UpdateOptions, updates: LogUpdates, result: WriteResult, tries: number,
): QaLogStatusData {
  if (!result.ok) return { kind: 'failed', error: result.error, unmerged: result.unmerged ?? 0 };
  if (result.value.status === 'written') return writtenOutcome(result.value);
  if (result.value.status === 'later' && result.retryLink) {
    return waitForLog(store, dealId, options, updates, result.retryLink, tries, result.value);
  }
  return canceledOutcome(result.value, result.unmerged);
}

// #1739: The original file can still have filed edits after the deal moved to a replacement.
function canceledOutcome(outcome: ExportOutcome, unmerged?: number): QaLogStatusData {
  return {
    kind: 'canceled',
    ...(outcome.status === 'canceled' && outcome.logChanged ? { logChanged: true } : {}),
    ...(unmerged ? { unmerged } : {}),
  };
}
