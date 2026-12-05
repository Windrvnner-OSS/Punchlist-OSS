/**
 * A deal's Q&A log: one consolidated log per deal, every party's questions in it, "Submitted by"
 * saying whose each is. The log is the team's own file on their NAS or drive, which people edit with or without the app;
 * the app records its location and mapped headers. The first spreadsheet imported into a deal is its log. A later
 * lender's list only adds and updates questions. An update reads the log as it is now and writes into it what the app
 * holds (logWrite), the version it replaces going to the folder's archive. A deal with no log imported gets one in the
 * app's own layout at its first update, in a folder a person picks. Replying to one party is an export filtered by
 * Submitted by, not a write into their file.
 */
import { control } from '../control';
import { changedLog, finishLogWrite, type ExportOutcome, type ExportResult } from './qaLogCommit';
import { dialogReportsFailure, resumeQaImportStep, type QaStepAdmission } from './qaImportJournal';
import { settled } from './settled';
import { loadedDeal } from './actions/loadedDeal';
import { savePreferenceChange } from './localSettings';
import type { Store } from './store';
import { sameContent } from '../domain/versions';
import { type QaLog } from '../domain/model';
import { dealQuestions, dealTwin, qaChanged } from './state';
import { logHolds } from '../domain/logWrite';
import {
  KeepQaLog, SetQaLogFolder, RecordQaLogExport, fileTaken,
} from './commands/qaLogs';
import { CSV_SHEET, windowsPath } from '../domain/sheets';
import { qaLogFolderKey, qaLogPlace } from '../domain/qaLogPath';
import { questionsSheet, suggestMapping, type Mapping } from '../domain/importExport';
import { errorText, ok, fail, rejected, type Failure, type Result } from '../domain/result';
import { logHeaders } from '../domain/qaLogLayout';
import { readLinkedLog, writeLinkedLog, type PlaceKept } from './qaLogFile';

export type { ExportOutcome } from './qaLogCommit';
export { keptRowTaken, NEW_KEPT_ROW, LEAVE_KEPT_OUT, type PlaceKept } from './qaLogFile';

/** a log's name: its file's name without the extension, and without " - vCurrent" */
export const logName = (file: string) => {
  const name = file.replace(/\.[^.]+$/, '').replace(/\s+-\s+vCurrent$/i, '');
  return name.trim() ? name : 'Q&A log';
};

/** the deal's log, if it has one */
export const logOf = (store: Store, dealId: string): QaLog | undefined => store.get().deals[dealId]?.qaLogs[0];

/** Mark this question’s current log update seen and forget marks from older updates. */
export function markQaLogSeen(store: Store, questionId: string): Result<void> {
  const state = store.get();
  const updateOf = (id: string) => state.deals[state.questions[id]?.dealId]?.qaLogs[0]?.last?.at;
  const at = updateOf(questionId);
  const question = state.questions[questionId];
  if (at === undefined || !question || !qaChanged(state, question).length) return ok(undefined);
  const stale = Object.entries(state.prefs.qaSeen).filter(([id, when]) => updateOf(id) !== when);
  return savePreferenceChange(store, ({ qaSeen }) => {
    const next = { ...qaSeen, [questionId]: at };
    for (const [id, when] of stale) {
      if (next[id] === when && id !== questionId) delete next[id];
    }
    return { qaSeen: next };
  });
}

/**
 * What an imported file can be to the deal's log, by where the file is (`path`, which only the desktop app knows):
 * 'same' when it is the deal's log already, 'new' when the deal has none and this file could be it, null otherwise.
 * A file in one of the deal's own document folders (the data room) is a document, never the log the app writes into.
 */
export function logChoice(store: Store, dealId: string, path: string | null): 'same' | 'new' | null {
  const at = path ? qaLogPlace(path) : null;
  if (!store.services.qaLogs || !at) return null;
  const folder = qaLogFolderKey(at.folder);
  const had = logOf(store, dealId);
  if (had) {
    const same = qaLogFolderKey(had.folder) === folder && windowsPath(had.file) === windowsPath(at.file);
    return same ? 'same' : null;
  }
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
  const opts = { ...dialogReportsFailure, quiet: true, idempotencyKey: key, admit };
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
      archive: log.last?.archive ?? '', at: store.services.clock.now(), by: store.get().user?.name ?? '',
      sent, changed: log.last?.changed ?? {},
    };
    const source = key ? {
      dealRev: deal.rev, questions: Object.fromEntries(questions.map(({ id, rev }) => [id, rev])),
    } : undefined;
    return store.dispatch(RecordQaLogExport, { dealId, name: log.name, last, source }, opts);
  }, admit);
}

/** a folder, from the folder picker; null when the person cancels */
async function pickFolder(store: Store): Promise<Result<string | null>> {
  const pick = store.services.fs.pickFolders; if (!pick) return fail({ kind: 'rejected', message: 'Folders can only be chosen in the desktop app' });
  const picked = await settled(() => pick());
  if (!picked.ok) return picked;
  return ok(picked.value[0] || null);
}

/** where the log is now, when it has moved: the folder picker, for a person to choose; null when they cancel */
export async function chooseLogFolder(store: Store, dealId: string): Promise<Result<string | null>> {
  const log = logOf(store, dealId); if (!log) return fail({ kind: 'notFound', message: 'This deal has no Q&A log yet' });
  const r = await pickFolder(store); if (!r.ok || !r.value) return r;
  const set = await store.dispatch(SetQaLogFolder, { dealId, name: log.name, folder: r.value }); return set.ok ? ok(r.value) : set;
}

/** a deal with no log imported: one is made in the app's own layout (as Export writes it), in a folder a person picks */
async function startLog(store: Store, dealId: string): Promise<Result<QaLog | null>> {
  const files = store.services.qaLogs!; const d = store.get().deals[dealId]; if (!d) return fail({ kind: 'notFound', message: 'Deal not found' });
  const folder = await pickFolder(store); if (!folder.ok || !folder.value) return folder.ok ? ok(null) : folder;
  const folderPath = folder.value;
  const grid = questionsSheet(dealQuestions(store.get(), dealId));
  const workbook = await settled(() => store.services.sheets.write('Q&A log', grid));
  if (!workbook.ok) return workbook;
  const twin = dealTwin(store.get(), d, true).replace(/[\\/:*?"<>|]/g, ' ');   // a deal that shares its name says which it is, so the two logs' files differ
  const name = `${d.name}${twin ? ` (${twin})` : ''} Q&A log`;
  const { ext, bytes } = workbook.value;
  const made = await settled(() => files.create!({ folder: folderPath, file: `${name}.${ext}`, bytes }));
  if (!made.ok) return made;
  const columns = grid[0].map(String);
  const log = {
    name, file: made.value.file, folder: folder.value, sheet: ext === 'csv' ? CSV_SHEET : 'Q&A log', headerRow: 1,
    mapping: suggestMapping(columns), headers: logHeaders({ columns }),
  };
  const r = await store.dispatch(KeepQaLog, { dealId, log }, { quiet: true });
  if (!r.ok) return r;
  return ok(log);
}

type WriteResult = ExportResult & { retryLink?: QaLog };

function sameLogLink(current: QaLog | undefined, captured: QaLog): boolean {
  if (!current) return false;
  const { last: _currentLast, ...currentLink } = current;
  const { last: _capturedLast, ...capturedLink } = captured;
  return sameContent(currentLink, capturedLink);
}

export function exportQaLog(store: Store, dealId: string, place?: PlaceKept): Promise<ExportResult> {
  return runLogUpdate(store, dealId, fail(rejected('Q&A log is being updated')),
    async () => {
      const { retryLink: _, ...result } = await writeQaLogSettled(store, dealId, place, logOf(store, dealId));
      return result;
    });
}

/** A log file, folder or workbook call that rejects is a failed result with its own text (#1643). */
async function writeQaLogSettled(
  store: Store, dealId: string, place: PlaceKept | undefined, linked: QaLog | undefined,
): Promise<WriteResult> {
  try {
    return await writeQaLog(store, dealId, place, linked);
  } catch (error) {
    return fail({ kind: 'failed', message: errorText(error) });
  }
}

async function writeQaLog(
  store: Store, dealId: string, place: PlaceKept | undefined, linked: QaLog | undefined,
): Promise<WriteResult> {
  const files = store.services.qaLogs;
  if (!files) return fail(rejected('Q&A logs are updated from the desktop app'));
  const loaded = await loadedDeal(store, dealId);
  if (!loaded.ok) return loaded;
  let created = false;
  if (!linked) {
    if (logOf(store, dealId)) return ok({ status: 'canceled' });
    const started = await startLog(store, dealId);
    if (!started.ok) return started;
    if (!started.value) return ok({ status: 'canceled' });
    linked = started.value;
    created = true;
  }
  // Read a fresh baseline on each retry, including any export recorded while the workbook was busy.
  const log = logOf(store, dealId);
  if (!log || !sameLogLink(log, linked)) return ok(changedLog);
  return writeLogFile(store, dealId, place, files, log, created, control.limits.recordTries);
}

async function writeLogFile(
  store: Store, dealId: string, place: PlaceKept | undefined,
  files: NonNullable<Store['services']['qaLogs']>, log: QaLog, created: boolean, tries: number,
): Promise<WriteResult> {
  const read = await readLinkedLog(files, log, true);
  if (!read.ok) return read;
  const qs = dealQuestions(store.get(), dealId);
  const held = log.last?.sent ?? {};
  const sent = new Map(Object.entries(held));
  const current = () => sameContent(logOf(store, dealId), log);
  const written = await writeLinkedLog(files, log, read.value, qs, sent, place, current);
  if (!written.ok) return written;
  // #1739: A busy save retries the association it used, including one created by this update.
  if (written.value.status === 'later') return { ...ok(written.value), retryLink: log };
  if (written.value.status === 'canceled') return ok(current() ? written.value : changedLog);
  const finished = await finishLogWrite(store, dealId, files, log, qs, held, written.value, created);
  if (!finished.ok && finished.retryTake && tries > 1 && current() && !store.quiescing) {
    return writeLogFile(store, dealId, place, files, log, created, tries - 1);
  }
  return finished;
}

type WrittenLog = Extract<ExportOutcome, { status: 'written' }>;
type UpdateCounts = Pick<WrittenLog, 'added' | 'answered' | 'updated' | 'changed' | 'unmerged'>;
type RetryLog = () => Promise<QaLogUpdateOutcome>;

export type QaLogUpdateOutcome =
  | { kind: 'busy' }
  | { kind: 'canceled'; unmerged?: number; logChanged?: true }
  | { kind: 'failed'; error: Failure; unmerged: number }
  | { kind: 'retrying'; by?: string; retry: RetryLog }
  | { kind: 'retryLimit'; minutes: number; retry: RetryLog }
  | { kind: 'created'; path: string; unmerged: number }
  | { kind: 'updated'; path: string; counts: UpdateCounts; clashed: number;
      action?: { kind: 'show'; questionId: string } };

type UpdateOptions = {
  place?: PlaceKept;
  /** Offers the outcome to the caller, also for background attempts. A waiting notice may supply its dismissal. */
  announce?: (outcome: QaLogUpdateOutcome) => (() => void) | undefined;
};
type WaitingUpdate = { cancel: () => void; linked: QaLog; tries: number; dismiss?: () => void };
type LogUpdates = { running: Map<string, Promise<void>>; waiting: Map<string, WaitingUpdate> };
const logUpdates = new WeakMap<Store, LogUpdates>();

async function runLogUpdate<T>(store: Store, dealId: string, busy: T, run: (updates: LogUpdates) => Promise<T>) {
  let updates = logUpdates.get(store);
  if (!updates) {
    updates = { running: new Map(), waiting: new Map() };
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

function writtenOutcome(store: Store, dealId: string, written: WrittenLog): QaLogUpdateOutcome {
  const { created, path, unmerged, changed, added, answered, updated, clashed } = written;
  if (created) return { kind: 'created', path, unmerged };
  const questions = dealQuestions(store.get(), dealId);
  const clash = questions.find((question) => clashed.includes(question.n));
  const action = clash ? { kind: 'show' as const, questionId: clash.id } : undefined;
  return { kind: 'updated', path, counts: { unmerged, changed, added, answered, updated },
    clashed: clash ? clashed.length : 0, action };
}

/** Update now, then retry a busy file every `timings.logRetryEvery`, `limits.logRetries` times. */
export function updateQaLog(store: Store, dealId: string, options: UpdateOptions = {}): Promise<QaLogUpdateOutcome> {
  return attemptQaLog(store, dealId, options, false);
}

function waitForLog(store: Store, dealId: string, options: UpdateOptions,
  updates: LogUpdates, linked: QaLog, tries: number, by?: string): QaLogUpdateOutcome {
  if (store.quiescing) return { kind: 'canceled' };
  if (!sameLogLink(logOf(store, dealId), linked)) return { kind: 'canceled', logChanged: true };
  const retry = () => attemptQaLog(store, dealId, options, false, linked);
  const { logRetries } = control.limits;
  const { logRetryEvery } = control.timings;
  const minutes = Math.max(1, Math.round(logRetryEvery * logRetries / 60_000));
  if (tries >= logRetries) return { kind: 'retryLimit', minutes, retry };
  const queued: WaitingUpdate = {
    cancel: store.after(logRetryEvery, () => retryWhenIdle(store, dealId, options, updates, queued)),
    linked,
    tries: tries + 1,
  };
  updates.waiting.set(dealId, queued);
  return { kind: 'retrying', by, retry };
}

/** A direct export can still be writing when a retry is due. Keep the retry and its notice until the write finishes. */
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
  const result = await runLogUpdate<QaLogUpdateOutcome>(store, dealId, { kind: 'busy' }, async (updates) => {
    const queued = updates.waiting.get(dealId);
    // #1739: A stale notice cannot cancel the replacement association's queued update.
    const stale = original && !sameLogLink(logOf(store, dealId), original);
    if (queued && (!stale || queued.linked === original)) {
      queued.cancel();
      updates.waiting.delete(dealId);
      queued.dismiss?.();
    }
    const linked = original ?? logOf(store, dealId);
    const result = await writeUpdate(store, dealId, options.place, linked, stale);
    const outcome = updateOutcome(store, dealId, options, updates, result, queued?.tries ?? 0);
    const dismiss = options.announce?.(outcome);
    const next = updates.waiting.get(dealId);
    if (next && outcome.kind === 'retrying') next.dismiss = dismiss;
    return outcome;
  });
  if (result.kind === 'busy' && !automatic) options.announce?.(result);
  return result;
}

function writeUpdate(store: Store, dealId: string, place: PlaceKept | undefined, linked: QaLog | undefined,
  stale: boolean | undefined): Promise<WriteResult> {
  if (stale) return Promise.resolve(ok(changedLog));
  if (store.quiescing) return Promise.resolve(ok({ status: 'canceled' }));
  return writeQaLogSettled(store, dealId, place, linked);
}

function updateOutcome(
  store: Store, dealId: string, options: UpdateOptions, updates: LogUpdates, result: WriteResult, tries: number,
): QaLogUpdateOutcome {
  if (!result.ok) return { kind: 'failed', error: result.error, unmerged: result.unmerged ?? 0 };
  if (result.value.status === 'written') return writtenOutcome(store, dealId, result.value);
  if (result.value.status === 'later' && result.retryLink) {
    return waitForLog(store, dealId, options, updates, result.retryLink, tries, result.value.by);
  }
  return canceledOutcome(result.value, result.unmerged);
}

// #1739: The original file can still have filed edits after the deal moved to a replacement.
function canceledOutcome(outcome: ExportOutcome, unmerged?: number): QaLogUpdateOutcome {
  return {
    kind: 'canceled',
    ...(outcome.status === 'canceled' && outcome.logChanged ? { logChanged: true } : {}),
    ...(unmerged ? { unmerged } : {}),
  };
}
