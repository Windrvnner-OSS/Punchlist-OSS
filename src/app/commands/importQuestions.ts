/**
 * Import a prepared table into a deal's Q&A log as one transaction: every row
 * lands or none does. The import matches each row like an XLOOKUP (`importMatches`): the same number, text and
 * sender, then the text and sender alone; it brings back a deleted question a row matches, and takes only the
 * non-empty incoming fields; a row that matches nothing, unless the person accepted a suggestion for it, is a new
 * question.
 * Status comes only from a mapped Status column. Undo restores each touched question to exactly what it
 * was before the batch — once, however many rows named it — and removes the
 * ones the batch created.
 */
import { isNameField, namesMatch, partyIdPart } from '../../domain/names';
import { z } from 'zod';
import { define, type Upsert, type AuditDraft, type Plan, type PlanCtx } from '../command';
import {
  Question, Finding, Tombstone, DealId, QuestionId, QuestionStatus, ImportedColumn, isRealDate,
} from '../../domain/model';
import { setResponse, setQuestionStatus, checkQuestion } from '../../domain/transitions';
import { numbering } from './questions';
import { lineOf, matchQuestions, withAccepted, AcceptedMatch } from '../../domain/qaMatch';
import {
  loggedResponse, sameText, sameWords, STATUS_LABEL, unreadImportCell, type ImportRow,
} from '../../domain/importExport';
import { ok, fail, notFound, rejected, type Result } from '../../domain/result';
import { conflictFor } from '../recordBuckets';
import { dealQuestions, nextQuestionNumber } from '../state';
import { key } from '../../domain/checklist';
import { namesSomeone, sameQuestionExceptRepeatedCells, withImportedCells } from '../../domain/importedCells';
import { snapshotTitle } from '../../domain/tombstoneTitle';
import { derivedId } from '../../domain/derivedId';
import { displacedResponses, type ShownNote } from './keptVersions';
import { changedSince } from './undo';
import { commandLabel } from '../commandLabels';
import type { Operation } from '../../domain/model';
import type { State } from '../state';

const Ymd = z.string().refine((v) => v === '' || isRealDate(v));
export const ImportRowSchema = z.object({
  cells: z.record(z.string(), z.string()).optional()
    .describe('The file number and retained mapped Q&A log cells as written, by field'),
  columns: z.array(ImportedColumn).optional()
    .describe('Non-blank cells of unmapped columns in file order, with verbatim headings and values'),
  line: z.number().int().positive().optional().describe('The row\'s line in the file'),
  n: z.number().int().positive().nullable().describe('The question number the row carries, or null when it has none'),
  text: z.string().min(1).describe('The question as written in the row'),
  askedBy: z.string().describe('Who asked it'),
  received: Ymd.describe('The date it was received, as YYYY-MM-DD, or blank'),
  workstream: z.string().describe('The workstream it belongs to'),
  priority: z.enum(['', 'High', 'Medium', 'Low']).describe('Its priority: High, Medium, Low, or blank'),
  response: z.string().describe('The response written in the row'),
  respondedBy: z.string().describe('Who responded'),
  responded: Ymd.describe('The date of the response, as YYYY-MM-DD, or blank'),
  status: z.union([QuestionStatus, z.literal('')])
    .describe('The status the row carries: open, answered, closed, or blank'),
});

/** a deal's deleted questions, newest deletion first: their tombstones, and each question as it was, by id */
function deletedQuestions(state: State, dealId: string) {
  const buried = Object.values(state.tombstones)
    .filter((t) => t.kind === 'question' && t.dealId === dealId && !t.of && !state.questions[t.id])
    .sort((a, b) => b.at.localeCompare(a.at));
  const gone = new Map(buried.map((t) => [t.id, Question.parse({ ...(t.snapshot as object) })]));
  return { buried, gone };
}

/**
 * Which question each row is, by row index. Look up each row among the live questions, then the deleted ones,
 * and add the suggestions the person accepted.
 */
// #1770: The XLOOKUP of the merge (docs/decisions.md): a row's number is preferred, and rows the number does not settle
// match in file order.
function importMatches(
  state: State, dealId: string, rows: ImportRow[], accepted: AcceptedMatch[],
): Map<number, string> {
  const deleted = [...deletedQuestions(state, dealId).gone.values()].sort((first, second) => first.n - second.n);
  const pools = [dealQuestions(state, dealId), deleted];
  const known = new Set(pools.flat().map((q) => q.id));
  return withAccepted(matchQuestions(rows, pools), rows, accepted, known);
}

/** What an import of no rows, or an issues list of no points, is refused with. */
export const NOTHING_TO_IMPORT = 'Nothing to import';

/** The input of the import, shared with the actions that preview and apply it. */
export const ImportQuestionsInput = z.object({
  dealId: DealId,
  rows: z.array(ImportRowSchema).min(1, NOTHING_TO_IMPORT).describe('The rows of the log'),
  skippedRows: z.array(z.object({
    line: z.number().int().positive().describe('The skipped row’s line in the file'),
    cells: z.array(ImportedColumn).describe('All non-blank cells in file column order'),
  })).optional()
    .describe('Rows with no question text and their original cells, in file order; left out, none are kept'),
  /** the person checked "Mark questions that have a response as Answered" */
  answerResponded: z.boolean().default(false).describe('True to mark the questions that have a response as answered'),
  /** suggestions the person accepted, for rows that matched nothing */
  accepted: z.array(AcceptedMatch).default([])
    .describe('Rows the person chose to match to an existing question'),
}).strict();

const importedMessage = (created: number, updated: number, restored: number) => (
  `Imported · ${created} new · ${updated} updated${restored ? ` · ${restored} restored` : ''}`
);

export type ImportInput = z.infer<typeof ImportQuestionsInput>;

// #1739: Rows that would edit a conflicted question or linked finding wait without blocking the rest.
function markWaitingRow(
  state: State, existing: Question, row: ImportRow, index: number,
  rowIds: Map<number, string>, waiting: Set<number>,
): boolean {
  const finding = existing.linkedFinding;
  if (!conflictFor(state, existing.id)
    && !(finding && row.response.trim() !== '' && conflictFor(state, finding))) return false;
  rowIds.set(index, existing.id);
  waiting.add(index);
  return true;
}

export interface ImportPlan extends Plan {
  /** Preview metadata lives only on the in-memory plan (#1771). */
  rowIds: Map<number, string>;
  matches: Map<number, string>;
  /** The rows whose question is waiting on a conflict, by row index (#1739) */
  waiting: Set<number>;
  unreadStatus: string[];
}

/**
 * What a settled import keeps of its input: the rows live on the questions, so only the rows skipped for having no
 * question text stay on the operation (#1779).
 */
function settledImportInput(dealId: DealId, input: z.infer<typeof ImportQuestionsInput>) {
  return { dealId, ...(input.skippedRows === undefined ? {} : { skippedRows: input.skippedRows }) };
}

function noteImportEdit(existing: Question, proposed: Question, noted: Set<string>, audit: AuditDraft[]): boolean {
  if (sameQuestionExceptRepeatedCells(
    { ...existing, response: loggedResponse(existing) }, { ...proposed, response: loggedResponse(proposed) },
  )) return false;
  if (!noted.has(proposed.id)) {
    noted.add(proposed.id);
    audit.push({ kind: 'edited', recordId: proposed.id, dealId: proposed.dealId, text: 'Updated by import' });
  }
  return true;
}

// #1931: An Answered cell without a response is unread, not a reason to reject the other cells.
function importStatus(
  question: Question, row: ImportRow, line: number, answerResponded: boolean,
  unread: string[], ctx: Pick<PlanCtx, 'at' | 'actor'>,
): Result<Question> {
  if (row.status === 'answered' && !question.response.trim()) {
    unread.push(unreadImportCell(line, 'status', row.cells?.status ?? STATUS_LABEL.answered));
    return ok(question);
  }
  const autoAnswer = answerResponded && row.response.trim() && question.status === 'open';
  const status = row.status || (autoAnswer ? 'answered' : '');
  if (!status || status === question.status) return ok(question);
  const changed = setQuestionStatus(question, status, ctx);
  return changed.ok ? ok(changed.value.record) : changed;
}

export const ImportQuestions = define({
  name: 'ImportQuestions',
  description: 'Bring in a Q&A log, updating matched questions and adding new ones',
  confirms: false,
  input: ImportQuestionsInput,
  targets(state: State, { dealId }: ImportInput) {
    const live = dealQuestions(state, dealId).map(({ id }) => id);
    const deleted = Object.values(state.tombstones)
      .filter((note) => note.kind === 'question' && note.dealId === dealId);
    return [...live, ...deleted.map(({ id }) => id), numbering(dealId)];
  },
  plan(state: State, input: ImportInput, ctx: PlanCtx): Result<ImportPlan> {
    const d = state.deals[input.dealId];
    if (!d) return fail(notFound('Deal not found', input.dealId));
    const c = { at: ctx.at, actor: ctx.actor };
    const originals = new Map(dealQuestions(state, d.id).map((q) => [q.id, q]));
    const work = new Map<string, Question>(originals);                 // current state of every question as rows apply
    const findings = new Map<string, Finding>(); const findingOriginals = new Map<string, Finding>();
    const created: string[] = []; const audit: AuditDraft[] = [];
    // number -> question id, kept up to date as rows apply (rebuilding it per row made large files take minutes)
    const numbers = new Map([...work.values()].map((q) => [q.n, q.id])); const editedNoted = new Set<string>();
    let maxN = nextQuestionNumber(state, d.id) - 1;                    // deleted questions keep their numbers
    // a deleted question a row matches is brought back rather than copied
    const { buried, gone } = deletedQuestions(state, d.id);
    const matchOf = importMatches(state, d.id, input.rows, input.accepted);
    // A new question's id is made from the deal, the file's own number, the party (lowercase, accents removed) and
    // the wording, so the same list imported on two PCs before they meet makes the same records, and the change files
    // hold one of each. The id is fixed at creation: an edit or renumbering later never changes it. The k-th row of
    // the file with the same four makes its own question (k is part of the id), and an id the deal already holds,
    // live, deleted or in two versions, passes to the next k, so a new row cannot write over another record.
    const held = (qid: string) => !!(state.questions[qid] || state.tombstones[qid] || state.conflicts[qid] || work.has(qid));
    const nth = new Map<string, number>();
    const importedId = (row: ImportRow) => {
      const parts = [d.id, row.n == null ? '' : String(row.n), partyIdPart(row.askedBy), key(row.text)];
      const base = parts.join('\0');
      let k = nth.get(base) ?? 0; let qid = derivedId('q', k ? [...parts, String(k)] : parts);
      while (held(qid)) { k++; qid = derivedId('q', [...parts, String(k)]); }
      nth.set(base, k + 1); return qid;
    };
    const restored: Tombstone[] = [];
    const linkedOf = (q: Question) => { if (!q.linkedFinding) return undefined; const f = findings.get(q.linkedFinding) ?? state.findings[q.linkedFinding]; if (f && !findingOriginals.has(f.id)) findingOriginals.set(f.id, state.findings[f.id]); return f; };

    const rowIds = new Map<number, string>();
    const waiting = new Set<number>();
    const unreadStatus: string[] = [];
    for (const [idx, row] of input.rows.entries()) {
      const line = lineOf(row, idx);
      const id = matchOf.get(idx);
      let existing = id ? work.get(id) : undefined;
      if (existing && markWaitingRow(state, existing, row, idx, rowIds, waiting)) continue;
      if (id && !existing) {                                            // a deleted question, back under its own number unless another now holds it
        const was = gone.get(id)!;
        const n = numbers.has(was.n) ? ++maxN : was.n;
        existing = { ...was, n }; numbers.set(n, id); restored.push(buried.find((t) => t.id === id)!);
        audit.push({ kind: 'restored', recordId: id, dealId: d.id, text: 'Brought back by import' });
      }
      let q: Question;
      if (existing) {
        q = { ...existing };
        // a cell of only spaces is as good as empty here: it never overwrites what the log holds. Any other value is
        // compared as the file holds it, with party names and workstreams compared under #262.
        // A Submitted by that names no one (only a period, say) matched as naming no one, so it leaves the party as it is.
        const given = (k: string, v: string) => (k === 'askedBy' ? namesSomeone(v) : v.trim() !== '');
        const fields = ['text', 'askedBy', 'received', 'workstream', 'priority', 'respondedBy', 'responded'] as const;
        for (const k of fields) {
          const same = isNameField(k) ? namesMatch : sameText;
          if (given(k, row[k]) && !same(row[k], q[k])) Object.assign(q, { [k]: row[k] });
        }
        q = withImportedCells(q, row);
      } else {
        // #1770: The file number is a matching key, never the main-log number for a new question.
        const n = ++maxN;
        const id = importedId(row);
        q = Question.parse({
          id,
          dealId: d.id,
          rev: 0,
          createdAt: ctx.at,
          updatedAt: ctx.at,
          n,
          text: row.text,
          askedBy: row.askedBy,
          received: row.received,
          workstream: row.workstream,
          // a row with no priority comes in as High
          priority: row.priority || 'High',
          respondedBy: row.respondedBy,
          responded: row.responded,
        });
        q = withImportedCells(q, row);
        numbers.set(n, id); created.push(id); audit.push({ kind: 'created', recordId: id, dealId: d.id, text: 'Imported' });
      }
      const beforeResponse = loggedResponse(q);
      const spacingOnly = q.response !== beforeResponse && sameWords(row.response, beforeResponse);
      if (row.response.trim() && !sameText(row.response, beforeResponse) && !spacingOnly) {
        const linked = linkedOf(q);
        // the response was written by whoever the file says responded, not by the person running the import (who is in the history entry); a row that names nobody claims no author.
        // The same words with other spaces or line breaks are still the words the response came with: its origin and
        // sources stay, and the file's text is what is stored (#1215).
        // a responder spelled like the stored one only by capitals or accents is the stored spelling (#262)
        const responder = row.respondedBy.trim() ? q.respondedBy : row.respondedBy;
        const prov = q.provenance && sameWords(row.response, beforeResponse)
          ? q.provenance
          : { origin: 'human' as const, sources: [], actor: responder, at: ctx.at };
        const r = setResponse(q, row.response, prov, linked, c);
        if (!r.ok) return r;
        q = { ...r.value.question.record, text: q.text };
        if (r.value.finding) { findings.set(r.value.finding.record.id, r.value.finding.record); audit.push(...r.value.finding.audit.map((a) => ({ ...a, kind: a.kind as any, recordId: r.value.finding!.record.id, dealId: d.id, ref: { questionId: q.id } }))); }
      }
      const status = importStatus(q, row, line, input.answerResponded, unreadStatus, c);
      if (!status.ok) return fail(rejected(`Row ${line}: ${status.error.message}`));
      q = status.value;
      const checked = checkQuestion(q);
      if (!checked.ok) return fail(rejected(`Row ${line}: ${checked.error.message}`));
      rowIds.set(idx, q.id);
      if (existing && !gone.has(q.id) && !noteImportEdit(existing, q, editedNoted, audit)) continue;
      q.updatedAt = ctx.at;
      work.set(q.id, q);
    }

    return ok(finishImport(state, input, ctx, {
      originals, work, findings, findingOriginals, created, restored, audit,
      preview: { rowIds, matches: matchOf, waiting, unreadStatus },
    }));
  },
});

type ImportWrites = {
  originals: Map<string, Question>;
  work: Map<string, Question>;
  findings: Map<string, Finding>;
  findingOriginals: Map<string, Finding>;
  created: string[];
  restored: Tombstone[];
  audit: AuditDraft[];
  preview: Pick<ImportPlan, 'rowIds' | 'matches' | 'waiting' | 'unreadStatus'>;
};

// #1931: The question changes, retained responses and Undo are committed together.
function finishImport(state: State, input: ImportInput, ctx: PlanCtx, writes: ImportWrites): ImportPlan {
  const { dealId } = input;
  const { originals, work, findings, findingOriginals, created, restored, audit, preview } = writes;
  const upserts: Upsert[] = [];
  const restore: Question[] = [];
  for (const question of work.values()) {
    const original = originals.get(question.id);
    if (!original) {
      upserts.push({ kind: 'question', record: question, expectedRev: null });
      continue;
    }
    if (JSON.stringify({ ...original, updatedAt: '' }) === JSON.stringify({ ...question, updatedAt: '' })) continue;
    upserts.push({ kind: 'question', record: question, expectedRev: original.rev });
    restore.push(original);
  }
  for (const finding of findings.values()) {
    upserts.push({ kind: 'finding', record: finding, expectedRev: findingOriginals.get(finding.id)!.rev });
  }
  if (!upserts.length) {
    return { ...preview, upserts, audit: [], message: 'Nothing in the file differs from the log' };
  }
  const buried = restored.map(({ snapshot }) => snapshot as Question);
  const displaced = displacedResponses(state, [...restore, ...buried], work, ctx.actor);
  const entries = displaced.map(({ record }) => record.id);
  const back = restored.map(({ id }) => id);
  const add = [
    ...[...created, ...back].map((id) => ({ kind: 'question' as const, id })),
    ...entries.map((id) => ({ kind: 'tombstone' as const, id })),
  ];
  const remove = back.map((id) => ({ kind: 'tombstone' as const, id }));
  // Only findings this import wrote: a finding it left alone is never put back (#50).
  const wroteFindings = [...findings.keys()].map((id) => findingOriginals.get(id)!);
  return {
    ...preview, dealId, upserts: [...upserts, ...displaced], audit,
    removes: remove.map((entry) => ({ ...entry, rev: null })),
    index: add.length ? { dealId, add, remove } : undefined,
    inverse: {
      command: 'RevertImport',
      input: { dealId, created, restore, findings: wroteFindings, buried: restored, entries },
    },
    settledInput: settledImportInput(dealId, input),
    message: importedMessage(created.length, restore.length, back.length),
  };
}

export const RevertImport = define({
  name: 'RevertImport',
  description: 'Take back an import: delete the questions it added and put back the ones it changed',
  confirms: false,
  /** buried: the deleted questions the import brought back, as they were deleted, so Undo deletes them again */
  input: z.object({
    dealId: DealId,
    created: z.array(QuestionId).describe('The questions the import added'),
    entries: z.array(z.string()).describe('Deleted entries made by the import'),
    restore: z.array(Question).describe('The questions the import changed, as they were'),
    findings: z.array(Finding).describe('The findings the import marked, as they were'),
    buried: z.array(Tombstone).default([])
      .describe('The deleted questions the import brought back, as they were deleted'),
    /** what the change it takes back was, for the notice and the history; an import when not given */
    said: z.string().optional()
      .describe('What the change being taken back was, for the notice; an import when not given'),
  }),
  targets: (_s, i) => [
    ...i.created, ...i.buried.map(({ id }) => id), ...i.restore.map(({ id }) => id),
    ...i.findings.map(({ id }) => id), ...i.entries,
  ],
  plan(state, input, ctx) {
    const upserts: Upsert[] = []; const removes = []; const reburied: string[] = []; const said = input.said ?? 'Import reverted';
    // A question the import made goes to Recently deleted, as any deleted question does, and the delete is marked as an
    // import's Undo: where another PC imported the same question (same id), that copy still stands once the two meet.
    const binned: string[] = [];
    for (const id of input.created) {
      const q = state.questions[id]; if (!q) continue;
      removes.push({ kind: 'question' as const, id, rev: q.rev, undoesImport: true as const });
      if (!state.tombstones[id]) {
        const record = Tombstone.parse({
          kind: 'question', dealId: q.dealId, id, title: snapshotTitle(q),
          at: ctx.at, actor: ctx.actor, snapshot: q, undoesImport: true,
        });
        upserts.push({ kind: 'tombstone', record, expectedRev: null });
        binned.push(id);
      }
    }
    for (const t of input.buried) { const q = state.questions[t.id]; if (!q) continue; removes.push({ kind: 'question' as const, id: t.id, rev: q.rev }); upserts.push({ kind: 'tombstone', record: t, expectedRev: null }); reburied.push(t.id); }
    for (const snap of input.restore) { const q = state.questions[snap.id]; if (!q) return fail(rejected(`Q${snap.n} was deleted since the import`)); upserts.push({ kind: 'question', record: { ...snap, rev: q.rev, updatedAt: ctx.at }, expectedRev: q.rev }); }
    for (const snap of input.findings) { const f = state.findings[snap.id]; if (f) upserts.push({ kind: 'finding', record: { ...snap, rev: f.rev, updatedAt: ctx.at }, expectedRev: f.rev }); }
    const entries = input.entries.map((id) => ({ kind: 'tombstone' as const, id }));
    const remove = [...removes.map(({ id }) => ({ kind: 'question' as const, id })), ...entries];
    const add = [...reburied, ...binned].map((id) => ({ kind: 'tombstone' as const, id }));
    return ok({
      dealId: input.dealId, upserts, removes: [...removes, ...entries.map((entry) => ({ ...entry, rev: null }))],
      index: remove.length ? { dealId: input.dealId, add, remove } : undefined,
      audit: [...[...binned, ...reburied].map((id) => ({ kind: 'deleted' as const, recordId: id, dealId: input.dealId, text: said })), ...input.restore.map((q) => ({ kind: 'edited' as const, recordId: q.id, dealId: input.dealId, text: said })), ...input.findings.filter((f) => state.findings[f.id]).map((f) => ({ kind: 'edited' as const, recordId: f.id, dealId: input.dealId, text: said }))],
      message: said,
    });
  },
});

/** A retained import that changed no records has a receipt, but must not replace the last real Undo. */
function unchangedImport(operation: Operation): boolean {
  return operation.state === 'succeeded' && operation.targets.length === 0 && !!operation.results
    && Object.keys(operation.results).length === 0;
}

/**
 * This PC's most recent import into the deal, while it has not been undone: what "Undo last import" in the Q&A menu takes
 * back, at any time after. Only the last one, and only from the journal of the PC that made it.
 * Null while the latest real import is pending or undone. An unchanged import leaves the previous Undo available.
 */
export function lastImport(state: Pick<State, 'ops'>, dealId: string): Operation | undefined {
  const last = Object.values(state.ops).filter((operation) => operation.command === 'ImportQuestions'
    && (operation.state === 'succeeded' || operation.state === 'pending') && !unchangedImport(operation)
    && (operation.input as { dealId?: string } | undefined)?.dealId === dealId)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id))[0];
  return last?.state === 'succeeded' && !last.undoneBy && last.inverse?.command === 'RevertImport' && last.results ? last : undefined;
}

// #1931: When partial Undo leaves a question alone, keep its old response in Deleted.
function unchangedDisplacements(state: State, entries: string[], changed: Set<string>, left: Set<string>) {
  return entries.filter((id) => {
    const recordId = (state.tombstones[id] as ShownNote | undefined)?.of;
    return recordId && !changed.has(id) && !left.has(recordId);
  });
}

/** Number of changed questions named in the summary. The preview returns the full list. */
const NAMED = 50;
/**
 * What "Undo last import" would do now, worked out without writing anything: the confirmation shows it before the person
 * goes ahead, and the command does it. `named` are the numbers of the questions changed since, which stay as they are.
 */
export function undoLastImportPlan(state: State, dealId: string, includeUnchanged = false, importId?: string) {
  const op = lastImport(state, dealId);
  if (importId !== undefined && op?.id !== importId) return fail(rejected('The last import changed. Review it again'));
  if (!op) return fail(notFound('No import to undo'));
  const parsed = RevertImport.input.safeParse(op.inverse!.input);
  if (!parsed.success) return fail(rejected('This import cannot be undone on this version of Punchlist'));
  const moved = changedSince(state, op.results!);
  if (moved === null) return fail(rejected('This import cannot be undone on this version of Punchlist'));
  const inv = parsed.data;
  const changed = new Set(moved.map((k) => k.slice(k.indexOf('/') + 1)));   // a question and its tombstone share an id
  // a question whose response marked a finding that has changed since stays as it is too, so the two still agree
  const linkOf = (id: string, snap?: Question) => state.questions[id]?.linkedFinding ?? snap?.linkedFinding;
  const gone = new Map(inv.buried.map((t) => [t.id, t.snapshot as Question | undefined]));
  const theirs = [...inv.restore.map((q) => [q.id, q] as const), ...inv.buried.map((t) => [t.id, gone.get(t.id)] as const)];
  for (const [id, snap] of theirs) { const f = linkOf(id, snap); if (f && changed.has(f)) changed.add(id); }
  const left = new Set([...theirs.map(([id]) => id), ...inv.created].filter((id) => changed.has(id)));
  const held = new Set([...left].map((id) => linkOf(id, inv.restore.find((q) => q.id === id) ?? gone.get(id))).filter(Boolean));
  const keep = {
    dealId: inv.dealId,
    created: inv.created.filter((id) => !left.has(id)),
    restore: inv.restore.filter((q) => !left.has(q.id)),
    buried: inv.buried.filter((t) => !left.has(t.id)),
    findings: inv.findings.filter((f) => !changed.has(f.id) && !held.has(f.id)),
    entries: unchangedDisplacements(state, inv.entries, changed, left),
  };
  // named: what is still there to see, and a question the import updated that has been deleted since (it is in Deleted as the import left it)
  const named = [...left].filter((id) => state.questions[id] || inv.restore.some((q) => q.id === id)).map((id) => state.questions[id]?.n ?? inv.restore.find((q) => q.id === id)!.n).sort((a, b) => a - b);
  if (!includeUnchanged && !keep.created.length && !keep.restore.length && !keep.buried.length) {
    return fail(rejected('Nothing to undo: all of the import changed since'));
  }
  // what goes to Deleted: the questions it added, and the deleted ones it brought back, that are still there
  const removed = keep.created.filter((id) => state.questions[id]).length + keep.buried.filter((t) => state.questions[t.id]).length;
  return ok({ op, keep, named, left, removed, restored: keep.restore.length });
}

export const UndoImportId = z.string().min(1).optional()
  .describe('The reviewed import handle, refused if it is no longer the last import');

/**
 * Takes back the last import, however long ago, as far as it still can. What the import wrote and nobody has
 * changed since is taken back as the notice's Undo would: the questions it added go to Deleted, deleted questions it
 * brought back are deleted again, and the questions it updated are put back as they were. A question changed since, by
 * anyone, is left as it is and named in the notice, with the finding its response marked. A question the import added
 * and someone has deleted since is already gone, and is not named.
 */
export const UndoLastImport = define({
  name: 'UndoLastImport',
  description: 'Take back the last Q&A import without overwriting later edits, for example undo imports',
  // #1739: A named Undo must not silently switch to a newer import.
  confirms: true,
  input: z.object({
    dealId: DealId,
    importId: UndoImportId,
  }),
  targets: (s, i) => lastImport(s, i.dealId)?.targets ?? [],
  plan(state, input, ctx) {
    const w = undoLastImportPlan(state, input.dealId, false, input.importId);
    if (!w.ok) return w;
    const { op, keep, named, removed } = w.value;
    // Lead with the total and show the question numbers from the full undo preview.
    const kept = named.length ? `, except ${named.length} changed since: ${named.slice(0, NAMED).map((n) => `Q${n}`).join(', ')}${named.length > NAMED ? ` and ${named.length - NAMED} more` : ''}` : '';
    const r = RevertImport.plan(state, keep, ctx);
    if (!r.ok) return r;
    return ok({
      ...r.value,
      // the import is marked undone in the same transaction, so neither its notice nor the menu offers it again
      upserts: [...r.value.upserts, { kind: 'op', record: { ...op, undoneBy: ctx.opId }, expectedRev: 'any' }],
      audit: r.value.audit.map((a) => ({ ...a, kind: 'undone' as const, text: a.text ?? `Undid ${commandLabel(op.command, op.input)}`, undoes: op.id })),
      inverse: undefined,
      message: `Import undone${kept || [removed && ` · ${removed} to Deleted`, keep.restore.length && ` · ${keep.restore.length} back as they were`].filter(Boolean).join('')}`,   // in the words of its confirmation
    });
  },
});
