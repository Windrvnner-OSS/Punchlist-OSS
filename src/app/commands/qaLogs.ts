/**
 * The deal's record of its Q&A log (one per deal, see src/app/qaLog.ts): where the file is, where its table is in it,
 * and what the last update wrote. The file itself is the team's, on their drive (QaLogFiles).
 */
import { z } from 'zod';
import type { State } from '../state';
import { define, type AuditDraft, type Plan, type PlanCtx, type Upsert } from '../command';
import {
  DealId, QaLog, Question, QuestionField, QuestionId, QuestionStatus, Priority, Finding, type Deal,
} from '../../domain/model';
import {
  setWorkbookResponse, workbookResponseAudit, editQuestionField, checkQuestion, setQuestionStatus,
} from '../../domain/transitions';
import { ok, fail, failedAs, notFound, rejected, type Result } from '../../domain/result';
import { keepDisplacedQuestion } from './keptVersions';
import { canTakeLogResponse, holds } from '../../domain/logWrite';
import { isWritableLogName, writableLogFormats } from '../../domain/sheets';
import { noted } from '../../ports/errorNotes';
import { sameLogFile } from '../../domain/qaLogPath';

const withLogs = (d: Deal, logs: QaLog[], at: string): Deal => ({ ...d, qaLogs: logs, updatedAt: at });

/** Keep the first log or update the same file’s layout without replacing its update history. */
export const KeepQaLog = define({
  name: 'KeepQaLog',
  description: 'Keep a Q&A log\'s file and table layout as the deal\'s log, after it is imported',
  confirms: false,
  input: z.object({
    dealId: DealId,
    log: QaLog.omit({ last: true }).describe('The log\'s file and where its table is'),
    created: QaLog.shape.last.unwrap().omit({ version: true }).optional()
      .describe('The baseline written when creating the first workbook'),
  }),
  targets: (_s, i) => [i.dealId],
  plan(state, input, ctx) {
    const d = state.deals[input.dealId];
    if (!d) return fail(notFound('Deal not found', input.dealId));
    if (!isWritableLogName(input.log.file)) {
      const formats = writableLogFormats.join(', ');
      return fail(rejected(`“${input.log.file}” cannot be linked as a Q&A log. Use ${formats}.`));
    }
    // #38: A concurrent adoption cannot replace the linked file or add another one.
    const linked = d.qaLogs[0];
    if (linked && (input.created || !sameLogFile(linked, input.log))) {
      return fail(rejected('This deal already has a Q&A log'));
    }
    const created = input.created && { last: { ...input.created, version: ctx.opId } };
    const log = QaLog.parse({ ...linked, ...input.log, ...created });
    // one file is one deal's log, even when two PCs import it into two deals at once (#38)
    const taken = fileTaken(state, d.id, log.file, log.folder, 'Choose another file');
    if (taken) return fail(rejected(taken));
    return ok({
      dealId: d.id,
      upserts: [{ kind: 'deal', record: withLogs(d, [log], ctx.at), expectedRev: d.rev }],
      audit: [],
      inverse: { command: 'RestoreQaLogs', input: { dealId: d.id, logs: d.qaLogs } },
    });
  },
});

/**
 * Two deals may share a name, and so may their logs' files: one file is one deal's log, or each would write the other's
 * answers into it. Why `file` in `folder` cannot be this deal's log, or null when it can; `next` says what to do
 * instead.
 */
export function fileTaken(
  state: { deals: Record<string, Deal> }, dealId: string, file: string, folder: string, next = 'Choose another folder',
): string | null {
  const sameFile = (log: QaLog) => sameLogFile(log, { folder, file });
  const taken = Object.values(state.deals).find((x) => x.id !== dealId && x.qaLogs.some(sameFile));
  if (!taken) return null;
  // the file named as the other deal holds it, however it was typed here
  const named = taken.qaLogs.find(sameFile)!.file;
  const deal = `${taken.name}${taken.counterparty ? ` (${taken.counterparty})` : ''}`;
  return `${deal} already uses “${named}” in this folder as its Q&A log. ${next}`;
}

/**
 * Two PCs that had not synced can each link one file to a different deal (#742). The deal with the lowest id keeps it;
 * for any other deal, why it must not write into the file, or null when it may.
 */
export function fileOwnedByOther(state: { deals: Record<string, Deal> }, dealId: string, log: QaLog): string | null {
  const lower = Object.values(state.deals).filter((x) => x.id < dealId);
  return fileTaken({ deals: Object.fromEntries(lower.map((x) => [x.id, x])) }, dealId, log.file, log.folder,
    'Choose another file');
}

export const qaLogFolderInput = z.object({
  dealId: DealId,
  name: z.string().min(1).describe('The name of the linked log'),
  folder: z.string().min(1).describe('The full path of the folder holding the log'),
});

/** The folder the log is in, when it has moved; the file keeps its name. What the app wrote stays: it is about the log's cells. */
export const MoveQaLogFolder = define({
  name: 'MoveQaLogFolder',
  description: 'Record the folder a deal\'s Q&A log has moved to',
  confirms: false,
  input: qaLogFolderInput,
  targets: (_s, i) => [i.dealId],
  plan(state, input, ctx) {
    const d = state.deals[input.dealId]; if (!d) return fail(notFound('Deal not found', input.dealId));
    const had = d.qaLogs.find((l) => l.name === input.name); if (!had) return fail(notFound('This deal has no log of that name', input.name));
    const taken = fileTaken(state, d.id, had.file, input.folder); if (taken) return fail(rejected(taken));
    const logs = d.qaLogs.map((l) => (l.name === input.name ? QaLog.parse({ ...l, folder: input.folder }) : l));
    return ok({ dealId: d.id, upserts: [{ kind: 'deal', record: withLogs(d, logs, ctx.at), expectedRev: d.rev }], audit: [{ kind: 'edited', recordId: d.id, dealId: d.id, field: 'Q&A log folder', to: input.folder }], inverse: { command: 'RestoreQaLogs', input: { dealId: d.id, logs: d.qaLogs } }, message: 'Q&A log folder set' });
  },
});

/** What a workbook made from a log depends on: where the log is and how its table reads. */
export const LINK_FIELDS = {
  file: true, folder: true, sheet: true, headerRow: true, headers: true, mapping: true,
} as const;
const linkOf = (log: Pick<QaLog, keyof typeof LINK_FIELDS>) => JSON.stringify(
  [log.file, log.folder, log.sheet, log.headerRow, log.headers, log.mapping]);

/**
 * A .csv log is saved as a workbook beside it, and the workbook is the deal's log from then on. The CSV is left as it
 * was. No Undo: the workbook is written, and the CSV is the archive copy the update records.
 */
export const MoveQaLogFile = define({
  name: 'MoveQaLogFile',
  description: 'Record the workbook a deal\'s .csv Q&A log was saved as, which is its log from then on',
  confirms: false,
  input: z.object({
    dealId: DealId,
    name: z.string().min(1).describe('The name of the linked log'),
    link: QaLog.pick(LINK_FIELDS)
      .describe('The association the workbook was made from, which the move is refused without'),
    file: z.string().min(1).describe('The file name of the workbook, in the same folder'),
  }),
  targets: (_s, i) => [i.dealId],
  plan(state, input, ctx) {
    const d = state.deals[input.dealId]; if (!d) return fail(notFound('Deal not found', input.dealId));
    const had = d.qaLogs.find((l) => l.name === input.name);
    if (!had) return fail(notFound('This deal has no log of that name', input.name));
    // the association (file, folder, layout) may have changed while the workbook was being made
    if (linkOf(had) !== linkOf(input.link)) return fail(rejected('The linked Q&A log changed'));
    const taken = fileTaken(state, d.id, input.file, had.folder);
    if (taken) return fail(rejected(taken));
    const moved = QaLog.parse({ ...had, file: input.file });
    const logs = d.qaLogs.map((l) => (l.name === input.name ? moved : l));
    return ok({
      dealId: d.id, upserts: [{ kind: 'deal', record: withLogs(d, logs, ctx.at), expectedRev: d.rev }],
      audit: [{ kind: 'edited', recordId: d.id, dealId: d.id, field: 'Q&A log file', to: input.file }],
      message: 'Q&A log saved as a workbook',
    });
  },
});

/** An update saved: what the log holds of the app's, so the next one knows which cells are still the app's. No Undo: the file is written. */
export const RecordQaLogExport = define({
  name: 'RecordQaLogExport',
  description: 'Record what an update of the Q&A log\'s file wrote, so the next one knows which cells are the app\'s',
  confirms: false,
  input: z.object({
    dealId: DealId,
    name: z.string().min(1).describe('The name of the log'),
    last: QaLog.shape.last.unwrap().partial({ version: true })
      .describe('What the update wrote to the log\'s file, with its version only if it keeps the last update\'s marks'),
    dealRev: z.number().int().optional()
      .describe('The deal revision when the linked Q&A log was checked for this write'),
    source: z.object({
      dealRev: z.number().int().describe('The revision of the deal that the update was made from'),
      questions: z.record(QuestionId, z.number().int())
        .describe('The revision of each question that the update was made from'),
    }).optional().describe('What the update was made from, refused if any of it changed since'),
  }),
  targets: (_s, i) => [i.dealId],
  plan(state, input, ctx) {
    const deal = state.deals[input.dealId];
    if (!deal) return fail(notFound('Deal not found', input.dealId));
    const last = { ...input.last, version: input.last.version ?? ctx.opId };
    const logs = deal.qaLogs.map((log) => (log.name === input.name ? { ...log, last } : log));
    const expectedRev = input.source?.dealRev ?? input.dealRev ?? deal.rev;
    // #1739: A queued export must still be updating the association it read.
    if (input.dealRev !== undefined
      && (deal.rev !== input.dealRev || !deal.qaLogs.some((log) => log.name === input.name))) {
      return fail(rejected('The linked Q&A log changed'));
    }
    const expects = input.source && Object.entries(input.source.questions)
      .map(([id, rev]) => ({ kind: 'question' as const, id, rev }));
    return ok({
      dealId: deal.id, upserts: [{ kind: 'deal', record: withLogs(deal, logs, ctx.at), expectedRev }],
      expects,
      expectsMembers: input.source && { dealId: deal.id, kind: 'question', ids: Object.keys(input.source.questions) },
      audit: [],
    });
  },
});

/** Undo for the two above that have one */
export const RestoreQaLogs = define({
  name: 'RestoreQaLogs',
  description: 'Put a deal\'s Q&A logs back as they were, which is how Undo takes back keeping or moving a log',
  confirms: false,
  input: z.object({ dealId: DealId, logs: z.array(QaLog).describe('The deal\'s logs as they were') }),
  targets: (_s, i) => [i.dealId],
  plan(state, input, ctx) {
    const d = state.deals[input.dealId]; if (!d) return fail(notFound('Deal not found', input.dealId));
    // an undo that would put a log back where another deal's log has been since is refused, as a move there would be; only a
    // log whose place the undo changes is looked at, so undoing an import is never refused over a file it leaves alone
    const now = (l: QaLog) => d.qaLogs.find((x) => x.name === l.name);
    for (const l of input.logs) { const was = now(l); const taken = !was || was.folder !== l.folder || was.file !== l.file ? fileTaken(state, d.id, l.file, l.folder) : null; if (taken) return fail(rejected(taken)); }
    return ok({ dealId: d.id, upserts: [{ kind: 'deal', record: withLogs(d, input.logs, ctx.at), expectedRev: d.rev }], audit: [] });
  },
});

function applyLogField(
  question: Question,
  field: string,
  value: string,
  ctx: { at: string; actor: string },
): Result<Question> {
  // #1932: Unusable team wording stays in the workbook without rejecting the other cells.
  if (field === 'priority' && !Priority.safeParse(value).success) return ok(question);
  const name = QuestionField.safeParse(field);
  if (!name.success) return fail(rejected(`${field} cannot be set here`));
  const edited = editQuestionField(question, name.data, value, ctx);
  return edited.ok ? ok(edited.value.record) : edited;
}

/** #1932: Leave a status the question cannot hold in the workbook, without dropping its other edits. */
function applyLogStatus(question: Question, value: string | undefined, ctx: { at: string; actor: string }): Question {
  const status = QuestionStatus.safeParse(value);
  if (!status.success || status.data === question.status) return question;
  const changed = setQuestionStatus(question, status.data, ctx);
  if (!changed.ok) return question;
  const next = changed.value.record;
  return checkQuestion(next).ok ? next : question;
}

/** Apply the log’s response first so a taken Answered status has a response. */
function applyLogCells(
  question: Question,
  set: Record<string, string>,
  ctx: { at: string; actor: string },
  linked: Finding | undefined,
): Result<{ next: Question; finding?: Finding }> {
  let next = question;
  let finding: Finding | undefined;
  if (set.response !== undefined && canTakeLogResponse(question, set.response, set.status)) {
    const author = set.responseAuthor ?? set.respondedBy ?? '';
    const response = setWorkbookResponse(next, set.response, author, linked, ctx);
    if (!response.ok) return response;
    next = response.value.question.record;
    finding = response.value.finding?.record;
  }
  for (const [field, value] of Object.entries(set)) {
    if (field === 'response' || field === 'responseAuthor' || field === 'status') continue;
    const edited = applyLogField(next, field, value, ctx);
    if (!edited.ok) return edited;
    next = edited.value;
  }
  next = applyLogStatus(next, set.status, ctx);
  const parsed = Question.safeParse(next);
  if (!parsed.success) return failedAs('rejected', `Q${question.n}: the log’s changes cannot be used`, parsed.error);
  const checked = checkQuestion(next); if (!checked.ok) return checked;
  return ok({ next, ...(finding ? { finding } : {}) });
}

/** Refuse the take if a question or the linked log changed after comparison (#1739). */
function logTakeRevisions(
  dealId: string, dealRev: number | undefined, questions: Record<string, number>,
): NonNullable<Plan['expects']> {
  const expects: NonNullable<Plan['expects']> = Object.entries(questions)
    .map(([id, rev]) => ({ kind: 'question', id, rev }));
  if (dealRev !== undefined) expects.push({ kind: 'deal', id: dealId, rev: dealRev });
  return expects;
}

function logTakeLinkChanged(currentRev: number | undefined, checkedRev: number | undefined): boolean {
  return checkedRev !== undefined && currentRev !== checkedRev;
}

function findingForLogTake(question: Question, findings: Record<string, Finding>): Finding | undefined {
  return question.linkedFinding ? findings[question.linkedFinding] : undefined;
}

// #1739: The workbook wins a both-changed cell. Keep the app version in the same commit and Undo.
function recordLogDisplacement(
  question: Question, next: Question, actor: string, tombstones: Parameters<typeof keepDisplacedQuestion>[3],
  set: Record<string, string>, displaced: Record<string, string> | undefined,
  changes: { upserts: Upsert[]; entries: string[] },
) {
  const applied = Object.entries(set).some(([field, value]) => displaced?.[field] !== undefined
    && holds(next, field, value));
  if (!applied) return;
  const writes = keepDisplacedQuestion(question, next, actor, tombstones);
  changes.upserts.push(...writes);
  changes.entries.push(...writes.map(({ record }) => record.id));
}

function logDisplacementEntries(entries: string[]) {
  return entries.map((id) => ({ kind: 'tombstone' as const, id }));
}

interface LogTakeChanges {
  upserts: Upsert[];
  entries: string[];
  snapshots: Question[];
  responseEvents: AuditDraft[];
  findingEdits: Map<string, { original: Finding; latest: Finding }>;
}

/** Record one workbook row and its response history as part of the same update (#2062). */
function recordLogTake(
  state: Pick<State, 'findings' | 'tombstones'>, question: Question, set: Record<string, string>,
  displaced: Record<string, string> | undefined, ctx: PlanCtx, changes: LogTakeChanges,
) {
  if (!Object.keys(set).length) return ok(undefined);
  const original = findingForLogTake(question, state.findings);
  const linked = original && (changes.findingEdits.get(original.id)?.latest ?? original);
  const applied = applyLogCells(question, set, ctx, linked);
  if (!applied.ok) return applied;
  const { next, finding } = applied.value;
  if (next === question) return ok(undefined);
  changes.upserts.push({ kind: 'question', record: next, expectedRev: question.rev });
  changes.snapshots.push(question);
  changes.responseEvents.push(...workbookResponseAudit(question, next));
  recordLogDisplacement(question, next, ctx.actor, state.tombstones, set, displaced, changes);
  if (finding && original) changes.findingEdits.set(original.id, { original, latest: finding });
  return ok(undefined);
}

export const TakeFromQaLog = define({
  name: 'TakeFromQaLog',
  description: 'Take in the cells that were changed only in the Q&A log\'s file, as an update finds them',
  confirms: false,
  input: z.object({
    dealId: DealId,
    dealRev: z.number().int().optional()
      .describe('The deal revision when the linked Q&A log was checked for this write'),
    set: z.record(z.string(), z.record(z.string(), z.string()))
      .describe('By question id and field, the values the log holds'),
    displaced: z.record(z.string(), z.record(z.string(), z.string())).default({})
      .describe('Competing app values to keep under Deleted, by question id and field'),
    source: z.object({
      questions: z.record(QuestionId, z.number().int()).describe('Revisions of the questions compared to the log'),
    }).optional().describe('The question revisions the update must still be using'),
  }),
  targets: (state, input) => {
    const questions = Object.keys(input.set);
    const findings = questions.map((id) => state.questions[id]?.linkedFinding).filter((id): id is string => !!id);
    return [...questions, ...findings];
  },
  plan(state, input, ctx) {
    if (logTakeLinkChanged(state.deals[input.dealId]?.rev, input.dealRev)) {
      return fail(rejected('The linked Q&A log changed', input.dealId));
    }
    // Apply responses to the same finding in order, then write one revision for the entire update (#336).
    const changes: LogTakeChanges = {
      upserts: [], snapshots: [], responseEvents: [], entries: [], findingEdits: new Map(),
    };
    for (const [id, set] of Object.entries(input.set)) {
      const question = state.questions[id];
      if (!question || question.dealId !== input.dealId) continue;
      const compared = input.source?.questions[id];
      if (compared !== undefined && compared !== question.rev) {
        return fail({ kind: 'conflict', recordId: id, message: 'A question changed during the log update' });
      }
      const recorded = recordLogTake(state, question, set, input.displaced[id], ctx, changes);
      // #1932: Leave the unusable row in the workbook and still take the other rows.
      if (!recorded.ok) noted(recorded.error, `Taking Q${question.n} from the Q&A log`);
    }
    const { upserts, snapshots, responseEvents, entries, findingEdits } = changes;
    const findings: Finding[] = [];
    for (const { original, latest } of findingEdits.values()) {
      upserts.push({ kind: 'finding', record: latest, expectedRev: original.rev });
      findings.push(original);
    }
    if (!upserts.length) return ok({ upserts: [], audit: [] });
    return ok({
      dealId: input.dealId,
      upserts,
      expects: logTakeRevisions(input.dealId, input.dealRev, input.source?.questions ?? {}),
      index: { dealId: input.dealId, add: logDisplacementEntries(entries) },
      audit: [
        ...snapshots.map((q) => ({
          kind: 'edited' as const, recordId: q.id, dealId: input.dealId, text: 'Changed in the Q&A log',
        })),
        ...responseEvents,
      ],
      inverse: { command: 'RestoreQuestionSnapshots', input: { dealId: input.dealId, snapshots, findings, entries } },
    });
  },
});

/** Undo of TakeFromQaLog: each question (and its finding's mark) as it was */
export const RestoreQuestionSnapshots = define({
  name: 'RestoreQuestionSnapshots',
  description: 'Put questions and their findings back as they were, which is Undo of taking in changes from the log',
  confirms: false,
  input: z.object({
    dealId: DealId,
    entries: z.array(z.string()).default([]).describe('Deleted entries to remove when restoring the questions'),
    snapshots: z.array(Question).describe('The questions as they were'),
    findings: z.array(Finding).describe('The linked findings as they were'),
  }),
  targets: (_s, i) => [...i.snapshots.map((q) => q.id), ...i.findings.map((f) => f.id), ...i.entries],
  plan(state, input, ctx) {
    const upserts: any[] = [];
    for (const snap of input.snapshots) { const q = state.questions[snap.id]; if (q) upserts.push({ kind: 'question', record: { ...snap, rev: q.rev, updatedAt: ctx.at }, expectedRev: q.rev }); }
    for (const was of input.findings) { const f = state.findings[was.id]; if (f) upserts.push({ kind: 'finding', record: { ...was, rev: f.rev, updatedAt: ctx.at }, expectedRev: f.rev }); }
    const entries = logDisplacementEntries(input.entries.filter((id) => state.tombstones[id]));
    return ok({
      dealId: input.dealId,
      upserts,
      removes: entries.map((entry) => ({ ...entry, rev: null })),
      index: { dealId: input.dealId, remove: entries },
      audit: input.snapshots.map((q) => ({ kind: 'edited', recordId: q.id, dealId: input.dealId, text: 'Restored' })),
    });
  },
});
