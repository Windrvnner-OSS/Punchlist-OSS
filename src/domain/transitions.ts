/**
 * The only functions that change a record's state. Commands call these; the
 * UI never does. Each returns the changed record(s) plus the audit kinds the
 * change implies. Pure: no I/O, no clock — `at` and `actor` are passed in.
 */
import { carryCites } from './citedEdits';
import { type Cited, findingPiecesFitSources, piecesFitSources, plainCited, sameCited } from './citedValue';
import type { AuditEntry, Question, QuestionStatus, Finding, FindingStatus, Provenance, QuestionField } from './model';
import { wordingHash } from './model';
import { namesMatch } from './names';
import { sameWords } from './importExport';
import { ok, fail, rejected, type Result } from './result';

interface Ctx { at: string; actor: string }

interface Changed<T> {
  record: T;
  audit: Pick<AuditEntry, 'kind' | 'field' | 'from' | 'to' | 'text'>[];
}

const QUESTION_MOVES: Record<QuestionStatus, QuestionStatus[]> = {
  open: ['answered', 'closed'],
  answered: ['open', 'closed'],
  closed: ['open', 'answered'],
};

function statusRefusal(q: Question, to: QuestionStatus) {
  if (q.status !== to && !QUESTION_MOVES[q.status].includes(to)) {
    return `A question cannot go from ${q.status} to ${to}`;
  }
  const answeredWithoutWords = to === 'answered' && !plainCited(q.response).trim();
  if (answeredWithoutWords) return 'A question is answered only when it has a response';
}

export function setQuestionStatus(q: Question, to: QuestionStatus, ctx: Ctx): Result<Changed<Question>> {
  if (q.status === to) return ok({ record: q, audit: [] });
  const refusal = statusRefusal(q, to);
  if (refusal) return fail(rejected(refusal));
  return ok({ record: { ...q, status: to, updatedAt: ctx.at }, audit: [{ kind: 'status', field: 'status', from: q.status, to }] });
}

export function editQuestionField(q: Question, field: QuestionField, value: string, ctx: Ctx): Result<Changed<Question>> {
  if ((q as any)[field] === value) return ok({ record: q, audit: [] });
  const next: Question = { ...q, [field]: value, updatedAt: ctx.at } as Question;
  return ok({ record: next, audit: [{ kind: 'edited', field, from: (q as any)[field], to: value }] });
}

export function isDraftStale(q: Question): boolean {
  return !!q.draft && q.draft.status === 'found' && q.draft.forWording !== wordingHash(q.text);
}

function responseAudit(from: Cited, to: Cited) {
  if (plainCited(to).trim()) return { kind: 'response' as const, field: 'response', from, to };
  return { kind: 'responseWithdrawn' as const, field: 'response', from };
}

/** History records evidence changes as pieces, even when a workbook only sends words (#2062). */
export function workbookResponseAudit(before: Question, after: Question) {
  if (sameCited(before.response, after.response)) return [];
  return [{ ...responseAudit(before.response, after.response), recordId: before.id, dealId: before.dealId }];
}

/** #2258: A workbook response belongs to its responder, even when the author is blank. */
export function setWorkbookResponse(
  question: Question, text: string, responder: string, linked: Finding | undefined, ctx: Ctx,
) {
  const same = responder.trim() && namesMatch(responder, question.respondedBy);
  const actor = same ? question.respondedBy : responder;
  const edit = typedResponseEdit(question, text, { at: ctx.at, actor });
  return setResponse(question, edit.response, edit.provenance, linked, ctx);
}

/** Share #1215's human edit rule across typed edits, imports and confirmation. */
export function typedResponseEdit(
  q: Question, text: string, ctx: Ctx,
): { response: Cited; provenance: Provenance | undefined } {
  const before = plainCited(q.response);
  if (text === before) return { response: q.response, provenance: q.provenance };
  const carried = carryCites(q.response, text);
  if (carried !== undefined) return { response: carried, provenance: q.provenance };
  const provenance = text.trim() ? { origin: 'human' as const, sources: [], actor: ctx.actor, at: ctx.at } : undefined;
  return { response: text, provenance };
}

/** A response arriving on a linked question marks the finding for reassessment, naming the question (#90). */
export function markFindingByResponse(linked: Finding, q: Pick<Question, 'id' | 'n'>, ctx: Ctx): Changed<Finding> {
  const by = linked.updatedOn?.questions ?? [];
  const questions = by.includes(q.id) ? by : [...by, q.id];
  const record: Finding = {
    ...linked, updated: true, updatedWhy: `Response received on Q${q.n}`, updatedOn: { questions }, updatedAt: ctx.at,
  };
  return { record, audit: [{ kind: 'response', text: `Response received on Q${q.n}` }] };
}

/**
 * Setting or clearing a response. Returns the changed question and, when the
 * question is linked to a finding, the changed finding — both or neither.
 */
export function setResponse(
  q: Question,
  response: Cited,
  prov: Provenance | undefined,
  linked: Finding | undefined,
  ctx: Ctx,
): Result<{ question: Changed<Question>; finding?: Changed<Finding> }> {
  const had = !!plainCited(q.response).trim();
  const has = !!plainCited(response).trim();
  const question: Changed<Question> = {
    record: { ...q, response, provenance: has ? prov : undefined, updatedAt: ctx.at },
    audit: [responseAudit(q.response, response)],
  };
  // A response reworded (other words, not only other spacing) is a new response for the finding
  const reworded = had && has && !sameWords(plainCited(q.response), plainCited(response));
  if (!linked || (had === has && !reworded)) return ok({ question });
  // A response arriving on a linked question marks the finding, naming the question; withdrawing it takes away only
  // what that response put there. A mark set for another reason (a check, a document) is never added to or cleared here:
  // it stands until a person reassesses, and the response is in the question's history.
  const by = linked.updatedOn?.questions ?? [];
  if (has) {
    if (linked.updated && !linked.updatedOn) return ok({ question });
    if (reworded && linked.updated && by.includes(q.id)) return ok({ question });    // already marked by this question: typing on adds nothing
    return ok({ question, finding: markFindingByResponse(linked, q, ctx) });
  }
  if (!linked.updated || !by.includes(q.id)) return ok({ question });
  const left = by.filter((id) => id !== q.id);
  const record: Finding = left.length ? { ...linked, updatedOn: { questions: left }, updatedAt: ctx.at } : { ...linked, updated: false, updatedWhy: '', updatedOn: undefined, updatedAt: ctx.at };
  return ok({ question, finding: { record, audit: [{ kind: 'responseWithdrawn', text: `Response removed from Q${q.n}` }] } });
}

const FINDING_MOVES: Record<FindingStatus, FindingStatus[]> = { open: ['closed'], closed: ['open'] };

export function setFindingStatus(f: Finding, to: FindingStatus, note: string | undefined, ctx: Ctx): Result<Changed<Finding>> {
  const audit: Changed<Finding>['audit'] = [];
  let next = f;
  if (f.status !== to) {
    if (!FINDING_MOVES[f.status].includes(to)) return fail(rejected(`A finding cannot go from ${f.status} to ${to}`));
    next = { ...next, status: to, closedAt: to === 'closed' ? ctx.at : undefined, updatedAt: ctx.at };
    audit.push({ kind: 'status', field: 'status', from: f.status, to });
  }
  if (note !== undefined && note.trim() && note !== f.note) {
    next = { ...next, note: f.note ? `${f.note}\n${note}` : note, updatedAt: ctx.at };
    audit.push({ kind: 'note', text: note });
  }
  return ok({ record: next, audit });
}

export function reviewFinding(f: Finding, reviewed: boolean, ctx: Ctx): Result<Changed<Finding>> {
  if (!!f.reviewed === reviewed) return ok({ record: f, audit: [] });
  return ok({
    record: { ...f, reviewed: reviewed ? { by: ctx.actor, at: ctx.at } : null, updatedAt: ctx.at },
    audit: [{ kind: reviewed ? 'reviewed' : 'unreviewed' }],
  });
}

/** Invariants for a question edit, not for restoring a saved version. */
export function checkQuestion(
  q: Question, missingResponse = 'An answered question must have a response',
): Result<Question> {
  const answeredWithoutWords = q.status === 'answered' && !plainCited(q.response).trim();
  if (answeredWithoutWords) return fail(rejected(missingResponse));
  if (!piecesFitSources(q.response, q.provenance?.sources.length ?? 0)) {
    return fail(rejected('A citation does not name a source on this response'));
  }
  const hasInvalidDraft = q.draft && !piecesFitSources(q.draft.text, q.draft.sources.length);
  if (hasInvalidDraft) {
    return fail(rejected('A citation does not name a source on this draft'));
  }
  if (q.n < 1) return fail(rejected('Question numbers start at 1'));
  return ok(q);
}

export function checkFinding(f: Finding): Result<Finding> {
  if (!findingPiecesFitSources(f.body, f.sources.length)) {
    return fail(rejected('A citation does not name a source on this finding'));
  }
  if (f.origin === 'ai' && f.sources.length < 1) return fail(rejected('A first-pass finding needs at least one source'));
  return ok(f);
}
