/**
 * Import a prepared table into a deal's Q&A log as one transaction: every row
 * lands or none does. Merge matches each row to a question like an XLOOKUP (`importMatches`): the same number, text and
 * sender, else the text and sender alone; it brings back a deleted question a row matches, and takes only the
 * non-empty incoming fields; a row that matches nothing, unless the person accepted a suggestion for it, is a new
 * question. Append adds every row except one that repeats a question (same text and sender), which it leaves out unless
 * the person adds it (#1676).
 * Status comes only from a mapped Status column. Undo restores each touched question to exactly what it
 * was before the batch — once, however many rows named it — and removes the
 * ones the batch created.
 */
import { z } from 'zod';
import { define, type Upsert, type AuditDraft } from '../command';
import {
  Question, Finding, Tombstone, DealId, QuestionId, FindingId, QuestionStatus, ImportedColumn, isRealDate,
} from '../../domain/model';
import { setResponse, setQuestionStatus, checkQuestion } from '../../domain/transitions';
import { numbering } from './questions';
import { existingDuplicates, lineOf, matchQuestions, withAccepted, AcceptedMatch } from '../../domain/qaMatch';
import { sameText, sameWords, type ImportRow } from '../../domain/importExport';
import { ok, fail, notFound, rejected } from '../../domain/result';
import { dealQuestions, nextQuestionNumber } from '../state';
import { derivedId } from '../../domain/derivedId';
import { key } from '../../domain/checklist';
import { namesSomeone, sameQuestionExceptRepeatedCells, withImportedCells } from '../../domain/importedCells';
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
    .filter((t) => t.kind === 'question' && t.dealId === dealId && !state.questions[t.id])
    .sort((a, b) => b.at.localeCompare(a.at));
  const gone = new Map(buried.map((t) => [t.id, Question.parse({ ...(t.snapshot as object) })]));
  return { buried, gone };
}

/**
 * Which question each row is, by row index, for the import and its preview alike. Merge looks each row up
 * (`matchQuestions`) among the live questions, then the deleted ones, and adds the suggestions the person accepted;
 * Append matches nothing.
 */
export function importMatches(
  state: State, dealId: string, mode: 'merge' | 'append', rows: ImportRow[], accepted: AcceptedMatch[],
): Map<number, string> {
  if (mode !== 'merge') return new Map();
  const pools = [dealQuestions(state, dealId), [...deletedQuestions(state, dealId).gone.values()]];
  const known = new Set(pools.flat().map((q) => q.id));
  return withAccepted(matchQuestions(rows, pools), rows, accepted, known);
}

/** What an import of no rows, or an issues list of no points, is refused with. */
export const NOTHING_TO_IMPORT = 'Nothing to import';

/** The input of the import, shared with the actions that preview and apply it. */
export const ImportQuestionsInput = z.object({
  dealId: DealId,
  mode: z.enum(['merge', 'append'])
    .describe('Merge matches rows to existing questions; append adds every row as new but a row that repeats one'),
  rows: z.array(ImportRowSchema).min(1, NOTHING_TO_IMPORT).describe('The rows of the log'),
  skippedRows: z.array(z.object({
    line: z.number().int().positive().describe('The skipped row’s line in the file'),
    cells: z.array(ImportedColumn).describe('All non-blank cells in file column order'),
  })).optional()
    .describe('Rows with no question text and their original cells, in file order; left out, none are kept'),
  /** the person checked "Mark questions that have a response as Answered" */
  answerResponded: z.boolean().default(false).describe('True to mark the questions that have a response as answered'),
  /** the lines of the rows an append was told it leaves out as repeats: it refuses if others are left out now */
  leftOut: z.array(z.number().int()).optional()
    .describe('The lines of the rows reported as left out as repeats; the import writes nothing if they changed'),
  /** suggestions the person accepted, for rows that matched nothing */
  accepted: z.array(AcceptedMatch).default([])
    .describe('Rows the person chose: in a merge a row matched to a question; in an append a repeat to add anyway'),
});

/**
 * In append mode, the rows that repeat a live question (same text and sender) and that the person has not chosen to
 * add: row index to the question it repeats (#1676). The import leaves them out; its preview and the actions list them.
 * A choice is an `accepted` entry for the row's line with the row's own text. Merge matches such rows itself.
 */
export function duplicateRows(
  state: State, dealId: string, mode: 'merge' | 'append', rows: ImportRow[], accepted: AcceptedMatch[],
): Map<number, string> {
  if (mode !== 'append') return new Map();
  const chosen = new Set(accepted.map((a) => `${a.line}\u0000${a.text}`));
  const found = existingDuplicates(rows, dealQuestions(state, dealId));
  for (const idx of [...found.keys()]) {
    if (chosen.has(`${lineOf(rows[idx], idx)}\u0000${rows[idx].text}`)) found.delete(idx);
  }
  return found;
}

/** What an import says of the rows it left out as repeats, to put after its counts. */
const leftOutNote = (count: number) => (count ? ` · ${count} left out` : '');

/** What an import that wrote nothing says: the file matches the log, or every row it held was left out as a repeat. */
const unchangedMessage = (leftOut: number) => (
  leftOut ? `Nothing added${leftOutNote(leftOut)}` : 'Nothing in the file differs from the log'
);

/** What an import that wrote something says, with the rows it left out as repeats last. */
const importedMessage = (created: number, updated: number, restored: number, leftOut: number) => (
  `Imported · ${created} new · ${updated} updated${restored ? ` · ${restored} restored` : ''}${leftOutNote(leftOut)}`
);

/** The inverse of an import: what Undo takes back (the questions it added, the ones it changed and brought back). */
const revertOf = (
  dealId: string, created: string[], restore: Question[], findings: Finding[], buried: unknown,
) => ({ command: 'RevertImport', input: { dealId, created, restore, findings, buried } });

/** The refusal when the rows left out as repeats are not the ones the caller was told of (#1676). */
export const LEFT_OUT_CHANGED = 'The rows left out as repeats changed since, so nothing was added';

/** True when the caller named the lines it was told are left out and they are not the lines left out now. */
function leftOutMoved(told: number[] | undefined, repeats: Map<number, string>, rows: ImportRow[]): boolean {
  if (!told) return false;
  const now = new Set([...repeats.keys()].map((idx) => lineOf(rows[idx], idx)));
  return told.length !== now.size || told.some((line) => !now.has(line));
}

/**
 * What a settled import keeps of its input: the rows live on the questions, so only the mode and the rows skipped for
 * having no question text stay on the operation (#1779).
 */
function settledImportInput(dealId: DealId, input: z.infer<typeof ImportQuestionsInput>) {
  return { dealId, mode: input.mode, ...(input.skippedRows === undefined ? {} : { skippedRows: input.skippedRows }) };
}

function noteImportEdit(existing: Question, proposed: Question, noted: Set<string>, audit: AuditDraft[]): boolean {
  if (sameQuestionExceptRepeatedCells(existing, proposed)) return false;
  if (!noted.has(proposed.id)) {
    noted.add(proposed.id);
    audit.push({ kind: 'edited', recordId: proposed.id, dealId: proposed.dealId, text: 'Updated by import' });
  }
  return true;
}

export const ImportQuestions = define({
  name: 'ImportQuestions',
  description:
    'Bring in the rows of a Q&A log as questions, merging them with existing ones or adding them as new '
    + 'but for repeats',
  confirms: false,
  input: ImportQuestionsInput,
  targets: (s, i) => [...dealQuestions(s, i.dealId).map((q) => q.id), ...Object.values(s.tombstones).filter((t) => t.kind === 'question' && t.dealId === i.dealId).map((t) => t.id), numbering(i.dealId)],
  plan(state, input, ctx) {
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
    // a number the file itself gives is never handed to a row without one: a later row with that number would be read as a change to it, and the first question lost
    const fileNumbers = new Set(input.rows.map((r) => r.n).filter((n): n is number => n != null));
    const nextFree = () => { let n = maxN + 1; while (fileNumbers.has(n)) n++; return n; };
    // a deleted question a row matches is brought back rather than copied
    const { buried, gone } = deletedQuestions(state, d.id);
    // a deleted question's number is never handed to another question, so it can always be restored under it
    const deadNumbers = new Set([...gone.values()].map((q) => q.n));
    const matchOf = importMatches(state, d.id, input.mode, input.rows, input.accepted);
    const repeats = duplicateRows(state, d.id, input.mode, input.rows, input.accepted);
    if (leftOutMoved(input.leftOut, repeats, input.rows)) return fail(rejected(LEFT_OUT_CHANGED));
    // A new question's id is made from the deal, the file's own number, the party and the wording, so the same list imported
    // on two PCs before they meet makes the same records, and the change files hold one of each. The id is fixed at
    // creation: an edit or renumbering later never changes it. The k-th row of the file with the same four makes its own
    // question (k is part of the id), and an id the deal already holds, live, deleted or in two versions, passes to the next k,
    // so a question already made, or a row added again by Append, is never a write over another record.
    const held = (qid: string) => !!(state.questions[qid] || state.tombstones[qid] || state.conflicts[qid] || work.has(qid));
    const nth = new Map<string, number>();
    const importedId = (row: ImportRow) => {
      const parts = [d.id, row.n == null ? '' : String(row.n), key(row.askedBy), key(row.text)]; const base = parts.join('\0');
      let k = nth.get(base) ?? 0; let qid = derivedId('q', k ? [...parts, String(k)] : parts);
      while (held(qid)) { k++; qid = derivedId('q', [...parts, String(k)]); }
      nth.set(base, k + 1); return qid;
    };
    // numbers rows of this file took as the file gave them, new or matched
    const took = new Set<number>(); const restored: Tombstone[] = [];
    const linkedOf = (q: Question) => { if (!q.linkedFinding) return undefined; const f = findings.get(q.linkedFinding) ?? state.findings[q.linkedFinding]; if (f && !findingOriginals.has(f.id)) findingOriginals.set(f.id, state.findings[f.id]); return f; };

    for (const [idx, row] of input.rows.entries()) {
      if (repeats.has(idx)) continue;                                   // raised to the person (#1676)
      const where = `Row ${row.line ?? idx + 2}`;                       // the line in the person's file, blank rows counted
      const id = matchOf.get(idx); let existing = id ? work.get(id) : undefined;
      if (id && !existing) {                                            // a deleted question, back under its own number unless another now holds it
        const was = gone.get(id)!; const n = numbers.has(was.n) ? nextFree() : was.n; maxN = Math.max(maxN, n);
        existing = { ...was, n }; numbers.set(n, id); restored.push(buried.find((t) => t.id === id)!);
        audit.push({ kind: 'restored', recordId: id, dealId: d.id, text: 'Brought back by import' });
      }
      let q: Question;
      if (existing) {
        if (existing.n === row.n) took.add(row.n);                       // a later new row with this number is kept under it too
        q = { ...existing };
        // a cell of only spaces is as good as empty here: it never overwrites what the log holds. Any other value is
        // compared character for character, as the file holds it (decision: the log's edit wins, exactly as written).
        // A Submitted by that names no one (only a period, say) matched as naming no one, so it leaves the party as it is.
        const given = (k: string, v: string) => (k === 'askedBy' ? namesSomeone(v) : v.trim() !== '');
        const fields = ['text', 'askedBy', 'received', 'workstream', 'priority', 'respondedBy', 'responded'] as const;
        for (const k of fields) {
          if (given(k, row[k]) && !sameText(row[k], (q as any)[k])) (q as any)[k] = row[k];
        }
        q = withImportedCells(q, row);
      } else {
        // the file's own number when no question holds it, live or deleted, or when an earlier row of this file took it (both are kept under it,
        // marked so a person renumbers one); otherwise the next free number
        const n = row.n != null && ((!numbers.has(row.n) && !deadNumbers.has(row.n)) || (input.mode === 'merge' && took.has(row.n))) ? row.n : nextFree(); maxN = Math.max(maxN, n); if (n === row.n) took.add(n);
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
      if (row.response.trim() && !sameText(row.response, q.response)) {         // only spaces is no response, as when typed in the app
        const linked = linkedOf(q);
        // the response was written by whoever the file says responded, not by the person running the import (who is in the history entry); a row that names nobody claims no author.
        // The same words with other spaces or line breaks are still the words the response came with: its origin and
        // sources stay, and the file's text is what is stored (#1215).
        const prov = q.provenance && sameWords(row.response, q.response)
          ? q.provenance
          : { origin: 'human' as const, sources: [], actor: row.respondedBy, at: ctx.at };
        const r = setResponse(q, row.response, prov, linked, c);
        if (!r.ok) return r;
        q = { ...r.value.question.record, text: q.text };
        if (r.value.finding) { findings.set(r.value.finding.record.id, r.value.finding.record); audit.push(...r.value.finding.audit.map((a) => ({ ...a, kind: a.kind as any, recordId: r.value.finding!.record.id, dealId: d.id, ref: { questionId: q.id } }))); }
      }
      // Only when the person asked for it, only where the file gives no status of its own, and only for a question still Open.
      const status = row.status || (input.answerResponded && row.response.trim() && q.status === 'open' ? 'answered' as const : '');
      if (status && status !== q.status) {
        const r = setQuestionStatus(q, status, c);
        if (!r.ok) return fail(rejected(`${where}: ${r.error.message}`));
        q = r.value.record;
      }
      const chk = checkQuestion(q); if (!chk.ok) return fail(rejected(`${where}: ${chk.error.message}`));
      if (existing && !gone.has(q.id) && !noteImportEdit(existing, q, editedNoted, audit)) continue;
      q.updatedAt = ctx.at;
      work.set(q.id, q);
    }

    const upserts: Upsert[] = []; const restore: Question[] = [];
    for (const q of work.values()) {
      const orig = originals.get(q.id);
      if (!orig) { upserts.push({ kind: 'question', record: q, expectedRev: null }); continue; }
      if (JSON.stringify({ ...orig, updatedAt: '' }) === JSON.stringify({ ...q, updatedAt: '' })) continue;
      upserts.push({ kind: 'question', record: q, expectedRev: orig.rev }); restore.push(orig);
    }
    for (const f of findings.values()) upserts.push({ kind: 'finding', record: f, expectedRev: findingOriginals.get(f.id)!.rev });
    const wroteFindings = [...findings.keys()].map((id) => findingOriginals.get(id)!);
    const updated = restore.length; const back = restored.map((t) => t.id);
    if (!upserts.length) return ok({ upserts: [], audit: [], message: unchangedMessage(repeats.size) });
    const add = [...created, ...back].map((id) => ({ kind: 'question' as const, id }));
    return ok({
      dealId: d.id, upserts, audit,
      removes: back.map((id) => ({ kind: 'tombstone' as const, id, rev: null })),
      index: add.length ? { dealId: d.id, add, remove: back.map((id) => ({ kind: 'tombstone' as const, id })) } : undefined,
      // only findings this import wrote: a finding it left alone is never put back (#50)
      inverse: revertOf(d.id, created, restore, wroteFindings, restored),
      settledInput: settledImportInput(d.id, input),
      message: importedMessage(created.length, updated, back.length, repeats.size),
    });
  },
});

export const RevertImport = define({
  name: 'RevertImport',
  description: 'Take back an import: delete the questions it added and put back the ones it changed',
  confirms: false,
  /** buried: the deleted questions the import brought back, as they were deleted, so Undo deletes them again */
  input: z.object({
    dealId: DealId,
    created: z.array(QuestionId).describe('The questions the import added'),
    restore: z.array(Question).describe('The questions the import changed, as they were'),
    findings: z.array(Finding).describe('The findings the import marked, as they were'),
    buried: z.array(Tombstone).default([])
      .describe('The deleted questions the import brought back, as they were deleted'),
    /** what the change it takes back was, for the notice and the history; an import when not given */
    said: z.string().optional()
      .describe('What the change being taken back was, for the notice; an import when not given'),
  }),
  targets: (_s, i) => [...i.created, ...i.buried.map((t) => t.id), ...i.restore.map((q) => q.id), ...i.findings.map((f) => f.id)],
  plan(state, input, ctx) {
    const upserts: Upsert[] = []; const removes = []; const reburied: string[] = []; const said = input.said ?? 'Import reverted';
    // A question the import made goes to Recently deleted, as any deleted question does, and the delete is marked as an
    // import's Undo: where another PC imported the same question (same id), that copy still stands once the two meet.
    const binned: string[] = [];
    for (const id of input.created) {
      const q = state.questions[id]; if (!q) continue;
      removes.push({ kind: 'question' as const, id, rev: q.rev, undoesImport: true as const });
      if (!state.tombstones[id]) { upserts.push({ kind: 'tombstone', record: Tombstone.parse({ kind: 'question', dealId: q.dealId, id, title: q.text.slice(0, 120), at: ctx.at, actor: ctx.actor, snapshot: q, undoesImport: true }), expectedRev: null }); binned.push(id); }
    }
    for (const t of input.buried) { const q = state.questions[t.id]; if (!q) continue; removes.push({ kind: 'question' as const, id: t.id, rev: q.rev }); upserts.push({ kind: 'tombstone', record: t, expectedRev: null }); reburied.push(t.id); }
    for (const snap of input.restore) { const q = state.questions[snap.id]; if (!q) return fail(rejected(`Q${snap.n} was deleted since the import`)); upserts.push({ kind: 'question', record: { ...snap, rev: q.rev, updatedAt: ctx.at }, expectedRev: q.rev }); }
    for (const snap of input.findings) { const f = state.findings[snap.id]; if (f) upserts.push({ kind: 'finding', record: { ...snap, rev: f.rev, updatedAt: ctx.at }, expectedRev: f.rev }); }
    return ok({
      dealId: input.dealId, upserts, removes,
      index: removes.length ? { dealId: input.dealId, remove: removes.map((r) => ({ kind: 'question' as const, id: r.id })), ...(reburied.length || binned.length ? { add: [...reburied, ...binned].map((id) => ({ kind: 'tombstone' as const, id })) } : {}) } : undefined,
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

/** how many questions a notice names before "and N more": the notice shows what fits on its line, and the whole text on hover */
const NAMED = 50;
/**
 * What "Undo last import" would do now, worked out without writing anything: the confirmation shows it before the person
 * goes ahead, and the command does it. `named` are the numbers of the questions changed since, which stay as they are.
 */
export function undoLastImportPlan(state: State, dealId: string) {
  const op = lastImport(state, dealId);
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
  const keep = { dealId: inv.dealId, created: inv.created.filter((id) => !left.has(id)), restore: inv.restore.filter((q) => !left.has(q.id)), buried: inv.buried.filter((t) => !left.has(t.id)), findings: inv.findings.filter((f) => !changed.has(f.id) && !held.has(f.id)) };
  // named: what is still there to see, and a question the import updated that has been deleted since (it is in Deleted as the import left it)
  const named = [...left].filter((id) => state.questions[id] || inv.restore.some((q) => q.id === id)).map((id) => state.questions[id]?.n ?? inv.restore.find((q) => q.id === id)!.n).sort((a, b) => a - b);
  if (!keep.created.length && !keep.restore.length && !keep.buried.length) return fail(rejected('Nothing to undo: all of the import changed since'));
  // what goes to Deleted: the questions it added, and the deleted ones it brought back, that are still there
  const removed = keep.created.filter((id) => state.questions[id]).length + keep.buried.filter((t) => state.questions[t.id]).length;
  return ok({ op, keep, named, removed, restored: keep.restore.length });
}

/**
 * Takes back the last import, however long ago, as far as it still can. What the import wrote and nobody has
 * changed since is taken back as the notice's Undo would: the questions it added go to Deleted, deleted questions it
 * brought back are deleted again, and the questions it updated are put back as they were. A question changed since, by
 * anyone, is left as it is and named in the notice, with the finding its response marked. A question the import added
 * and someone has deleted since is already gone, and is not named.
 */
export const UndoLastImport = define({
  name: 'UndoLastImport',
  description: 'Take back a deal\'s last import, leaving alone any question changed since',
  // The window asks first: the Undo the last import dialog (src/ui/qa.tsx, mounted in src/ui/app.tsx)
  confirms: true,
  input: z.object({ dealId: DealId }),
  targets: (s, i) => lastImport(s, i.dealId)?.targets ?? [],
  plan(state, input, ctx) {
    const w = undoLastImportPlan(state, input.dealId);
    if (!w.ok) return w;
    const { op, keep, named, removed } = w.value;
    // the notice is one line: the count leads, then the numbers, and what does not fit shows on hover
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
export { FindingId };
