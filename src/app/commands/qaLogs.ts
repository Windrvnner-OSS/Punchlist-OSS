/**
 * The deal's record of its Q&A log (one per deal, see src/app/qaLog.ts): where the file is, where its table is in it,
 * and what the last update wrote. The file itself is the team's, on their drive (QaLogFiles).
 */
import { z } from 'zod';
import { define, type Plan, type Upsert } from '../command';
import { DealId, QaLog, Question, QuestionId, QuestionStatus, Finding, type Deal } from '../../domain/model';
import { setResponse, editQuestionField, checkQuestion } from '../../domain/transitions';
import { ok, fail, notFound, rejected, type Result } from '../../domain/result';
import { keepAside } from './keptVersions';
import { windowsPath } from '../../domain/sheets';
import { qaLogFolderKey } from '../../domain/qaLogPath';

/** the fields a version may set besides Response and Status (as EditQuestionField takes them) */
const QuestionFieldName = z.enum(['text', 'askedBy', 'received', 'workstream', 'priority', 'respondedBy', 'responded']);

const withLogs = (d: Deal, logs: QaLog[], at: string): Deal => ({ ...d, qaLogs: logs, updatedAt: at });

/** A log imported (the deal's first, or the same file again): the deal's log from now on. What the last update wrote stays, if it had one. */
export const KeepQaLog = define({
  name: 'KeepQaLog',
  description: 'Keep a Q&A log\'s file and table layout as the deal\'s log, after it is imported',
  confirms: false,
  input: z.object({
    dealId: DealId,
    log: QaLog.omit({ last: true }).describe('The log\'s file and where its table is'),
  }),
  targets: (_s, i) => [i.dealId],
  plan(state, input, ctx) {
    const d = state.deals[input.dealId]; if (!d) return fail(notFound('Deal not found', input.dealId));
    const had = d.qaLogs.find((l) => l.name === input.log.name);
    const log = QaLog.parse({ ...had, ...input.log });
    // one file is one deal's log, even when two PCs import it into two deals at once (#38)
    const taken = fileTaken(state, d.id, log.file, log.folder, 'Choose another file');
    if (taken) return fail(rejected(taken));
    return ok({ dealId: d.id, upserts: [{ kind: 'deal', record: withLogs(d, [...d.qaLogs.filter((l) => l.name !== log.name), log], ctx.at), expectedRev: d.rev }], audit: [], inverse: { command: 'RestoreQaLogs', input: { dealId: d.id, logs: d.qaLogs } } });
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
  const folderKey = qaLogFolderKey(folder);
  const fileKey = windowsPath(file);
  const sameFile = (log: QaLog) => qaLogFolderKey(log.folder) === folderKey && windowsPath(log.file) === fileKey;
  const taken = Object.values(state.deals).find((x) => x.id !== dealId && x.qaLogs.some(sameFile));
  if (!taken) return null;
  // the file named as the other deal holds it, however it was typed here
  const named = taken.qaLogs.find(sameFile)!.file;
  const deal = `${taken.name}${taken.counterparty ? ` (${taken.counterparty})` : ''}`;
  return `${deal} already uses “${named}” in this folder as its Q&A log. ${next}`;
}

/** The folder the log is in, when it has moved; the file keeps its name. What the app wrote stays: it is about the log's cells. */
export const SetQaLogFolder = define({
  name: 'SetQaLogFolder',
  description: 'Record the folder a deal\'s Q&A log has moved to',
  confirms: false,
  input: z.object({
    dealId: DealId,
    name: z.string().min(1).describe('The name of the log'),
    folder: z.string().min(1).describe('The folder the log\'s file is now in'),
  }),
  targets: (_s, i) => [i.dealId],
  plan(state, input, ctx) {
    const d = state.deals[input.dealId]; if (!d) return fail(notFound('Deal not found', input.dealId));
    const had = d.qaLogs.find((l) => l.name === input.name); if (!had) return fail(notFound('This deal has no log of that name', input.name));
    const taken = fileTaken(state, d.id, had.file, input.folder); if (taken) return fail(rejected(taken));
    const logs = d.qaLogs.map((l) => (l.name === input.name ? QaLog.parse({ ...l, folder: input.folder }) : l));
    return ok({ dealId: d.id, upserts: [{ kind: 'deal', record: withLogs(d, logs, ctx.at), expectedRev: d.rev }], audit: [{ kind: 'edited', recordId: d.id, dealId: d.id, field: 'Q&A log folder', to: input.folder }], inverse: { command: 'RestoreQaLogs', input: { dealId: d.id, logs: d.qaLogs } }, message: 'Q&A log folder set' });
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
    last: QaLog.shape.last.unwrap().describe('What the update wrote to the log\'s file'),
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
    const logs = deal.qaLogs.map((log) => (log.name === input.name ? { ...log, last: input.last } : log));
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

/**
 * A person chooses between the two versions of a question's cells (the app's, and the Q&A log's, as the last update left
 * them in `kept`). `set`: the fields the app takes, in its own terms (the log's version, or a merged response); empty when
 * the app's version is kept. `sent`: what the log's cells are to be recorded as holding of the app's, so the next update
 * writes the choice into the file (or leaves it, where the log already says it). The choice is kept on the question
 * (`logPick`, for the update `of`), so it writes that one record and its finding, never the deal's log record. One step,
 * so one Undo puts the question back.
 */
export const ChooseQaVersion = define({
  name: 'ChooseQaVersion',
  description: 'Choose between a question\'s version and the Q&A log\'s version of the cells where both changed',
  confirms: false,
  input: z.object({
    dealId: DealId,
    questionId: QuestionId,
    /** the update the choice answers: its `last.at` */
    of: z.string().describe('The update of the log that the choice answers'),
    set: z.record(z.string(), z.string())
      .describe('By field, the values the app takes; empty to keep the app\'s version'),
    sent: z.record(z.string(), z.string()).describe('By field, the values to record as the app\'s in the next update'),
    /** 'ai': the response is a merged draft used as the AI wrote it */
    origin: z.enum(['ai', 'human']).default('human')
      .describe('Whether the response is a merged draft used as written, or a person\'s'),
  }),
  targets: (s, i) => { const q = s.questions[i.questionId]; return [i.questionId, ...(q?.linkedFinding ? [q.linkedFinding] : [])]; },
  plan(state, input, ctx) {
    const d = state.deals[input.dealId]; const log = d?.qaLogs[0]; if (!d || !log?.last) return fail(notFound('This deal has no Q&A log yet', input.dealId));
    // a choice made against an update that another has replaced since is about cells the person no longer sees
    if (log.last.at !== input.of) return fail(rejected('The Q&A log was updated since. Open the question again'));
    const q = state.questions[input.questionId]; if (!q || q.dealId !== d.id) return fail(notFound('Question not found', input.questionId));
    const linked = q.linkedFinding ? state.findings[q.linkedFinding] : undefined;
    const r = applyVersion(q, input.set, ctx, linked, input.origin);
    if (!r.ok) return r;
    const { finding } = r.value;
    const had = q.logPick?.of === input.of ? q.logPick.sent : {};
    const next: Question = { ...r.value.next, logPick: { of: input.of, sent: { ...had, ...input.sent } }, updatedAt: ctx.at };
    // nothing is thrown away: the app's version, when the log's or a merged one is taken over it, is listed
    // under Deleted, "Superseded by" the person who chose, and can be restored there (keptVersions). The log's version, when
    // the app's is kept, is not lost either: the update saves the file it replaces to the folder's archive first.
    // the same words with only the AI label changed (a merge used as drafted that repeats the app's) set nothing aside
    const aside = keepAside('question', d.id, q.id, [{ snapshot: q, by: ctx.actor, from: 'In the app', at: q.updatedAt, edited: true }], [{ ...r.value.next, provenance: q.provenance }], state.tombstones);
    const upserts: any[] = [{ kind: 'question', record: next, expectedRev: q.rev }, ...aside.upserts];
    if (finding && linked) upserts.push({ kind: 'finding', record: finding, expectedRev: linked.rev });
    return ok({ dealId: d.id, upserts, ...(aside.ids.length ? { index: { dealId: d.id, add: aside.ids.map((id) => ({ kind: 'tombstone' as const, id })) } } : {}),
      audit: [{ kind: 'edited', recordId: q.id, dealId: d.id, text: 'Version chosen' }],
      inverse: { command: 'RestoreQaVersion', input: { dealId: d.id, questionId: q.id, of: input.of, snapshot: q, finding: finding && linked ? linked : null, entries: aside.ids } } });
  },
});

/** Undo of a choice between versions: the question (its choice with it) and its finding's mark as they were */
export const RestoreQaVersion = define({
  name: 'RestoreQaVersion',
  description: 'Take back a choice between versions: the question and its finding go back as they were',
  confirms: false,
  input: z.object({
    dealId: DealId,
    questionId: QuestionId,
    /** the update the choice answered */
    of: z.string().describe('The update of the log that the choice answered'),
    snapshot: Question.describe('The question as it was'),
    finding: Finding.nullable().describe('The linked finding as it was, or null when it was left alone'),
    /** the Deleted entries the choice made */
    entries: z.array(z.string()).default([]).describe('The Deleted entries the choice made, which go again'),
  }),
  targets: (s, i) => { const q = s.questions[i.questionId]; return [i.questionId, ...(q?.linkedFinding ? [q.linkedFinding] : []), ...i.entries]; },
  plan(state, input, ctx) {
    const q = state.questions[input.questionId]; if (!q || q.dealId !== input.dealId) return fail(notFound('Question not found', input.questionId));
    // once an update has written the choice into the file, putting the question back would not bring the two versions back
    if (state.deals[input.dealId]?.qaLogs[0]?.last?.at !== input.of) return fail(rejected('The Q&A log was updated since, with this choice in it. Change the question instead'));
    const upserts: any[] = [{ kind: 'question', record: { ...input.snapshot, rev: q.rev, updatedAt: ctx.at }, expectedRev: q.rev }];
    const linked = q.linkedFinding ? state.findings[q.linkedFinding] : undefined;
    if (input.finding && linked) upserts.push({ kind: 'finding', record: { ...input.finding, rev: linked.rev, updatedAt: ctx.at }, expectedRev: linked.rev });
    // the version the choice set aside is the question again: its entry under Deleted goes (one restored meanwhile is gone already)
    const entries = input.entries.filter((id) => state.tombstones[id]);
    return ok({ dealId: input.dealId, upserts, ...(entries.length ? { removes: entries.map((id) => ({ kind: 'tombstone' as const, id, rev: null })), index: { dealId: input.dealId, remove: entries.map((id) => ({ kind: 'tombstone' as const, id })) } } : {}),
      audit: [{ kind: 'edited', recordId: q.id, dealId: input.dealId, text: 'Restored' }] });
  },
});

function applyVersionField(
  question: Question,
  field: string,
  value: string,
  ctx: { at: string; actor: string },
): Result<Question> {
  if (field === 'status') {
    const status = QuestionStatus.safeParse(value);
    if (!status.success) return fail(rejected(`“${value}” is not a status`));
    return ok({ ...question, status: status.data, updatedAt: ctx.at });
  }
  const name = QuestionFieldName.safeParse(field);
  if (!name.success) return fail(rejected(`${field} cannot be set here`));
  const edited = editQuestionField(question, name.data, value, ctx);
  return edited.ok ? ok(edited.value.record) : edited;
}

/**
 * A question with a version's fields set (`set`, in the app's own terms), as ChooseQaVersion and TakeFromQaLog set them: the
 * response first (`origin`: 'ai' for a merged draft used as the AI wrote it, as AcceptDraft labels one), so a status of
 * Answered taken with it finds one, its finding's mark with it; a status is taken as it is,
 * as a version is put back. Fails when the result is not a valid question.
 */
function applyVersion(
  question: Question,
  set: Record<string, string>,
  ctx: { at: string; actor: string },
  linked: Finding | undefined,
  origin: 'ai' | 'human' = 'human',
): Result<{ next: Question; finding?: Finding }> {
  let next = question;
  let finding: Finding | undefined;
  if (set.response !== undefined) {
    const provenance = set.response.trim() ? { origin, sources: [], actor: ctx.actor, at: ctx.at } : undefined;
    const response = setResponse(next, set.response, provenance, linked, ctx);
    if (!response.ok) return response;
    next = response.value.question.record;
    finding = response.value.finding?.record;
  }
  for (const [field, value] of Object.entries(set)) {
    if (field === 'response') continue;
    const edited = applyVersionField(next, field, value, ctx);
    if (!edited.ok) return edited;
    next = edited.value;
  }
  if (!Question.safeParse(next).success) return fail(rejected(`Q${question.n}: that version cannot be used as it is`));
  const checked = checkQuestion(next); if (!checked.ok) return checked;
  return ok({ next, ...(finding ? { finding } : {}) });
}

/**
 * The log's cells for a question, without any the app changed after the update compared it: that is the person's newer
 * edit, so the cell is left for two versions (#40)
 */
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

/**
 * An update takes in the cells only the Q&A log changed (an edit in the log is the latest), in one step:
 * `set` by question id, each field in the app's terms. The questions are marked Changed by the log's record (`changed`),
 * which the update writes. A question whose cells cannot be used stays as it is. Undo restores the changed questions
 * and their findings.
 */
function keepLogDisplacement(
  question: Question, next: Question, actor: string, tombstones: Parameters<typeof keepAside>[5],
) {
  const version = { snapshot: question, by: actor, from: 'In the app', at: question.updatedAt, edited: true };
  return keepAside('question', question.dealId, question.id, [version], [next], tombstones);
}

function logDisplacementEntries(entries: string[]) {
  return entries.map((id) => ({ kind: 'tombstone' as const, id }));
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
  targets: (s, i) => [...Object.keys(i.set), ...Object.keys(i.set).map((id) => s.questions[id]?.linkedFinding).filter((x): x is string => !!x)],
  plan(state, input, ctx) {
    if (logTakeLinkChanged(state.deals[input.dealId]?.rev, input.dealRev)) {
      return fail(rejected('The linked Q&A log changed'));
    }
    const upserts: Upsert[] = [];
    const snapshots: Question[] = [];
    const entries: string[] = [];
    // Apply responses to the same finding in order, then write one revision for the entire update (#336).
    const findingEdits = new Map<string, { original: Finding; latest: Finding }>();
    for (const [id, set] of Object.entries(input.set)) {
      const question = state.questions[id];
      if (!question || question.dealId !== input.dealId) continue;
      const compared = input.source?.questions[id];
      if (compared !== undefined && compared !== question.rev) {
        return fail({ kind: 'conflict', recordId: id, message: 'A question changed during the log update' });
      }
      if (!Object.keys(set).length) continue;
      const original = findingForLogTake(question, state.findings);
      const linked = original && (findingEdits.get(original.id)?.latest ?? original);
      const applied = applyVersion(question, set, ctx, linked);
      if (!applied.ok || applied.value.next === question) continue;
      upserts.push({ kind: 'question', record: applied.value.next, expectedRev: question.rev });
      snapshots.push(question);
      if (Object.keys(set).some((field) => input.displaced[id]?.[field] !== undefined)) {
        const aside = keepLogDisplacement(question, applied.value.next, ctx.actor, state.tombstones);
        upserts.push(...aside.upserts);
        entries.push(...aside.ids);
      }
      const { finding } = applied.value;
      if (finding && original) findingEdits.set(original.id, { original, latest: finding });
    }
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
      audit: snapshots.map((q) => ({
        kind: 'edited', recordId: q.id, dealId: input.dealId, text: 'Changed in the Q&A log',
      })),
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
