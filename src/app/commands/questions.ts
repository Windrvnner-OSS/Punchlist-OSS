import { appWritten, carryMarkers, draftCitationStart, markerProblem, newInvalidMarker } from '../../domain/cite';
import { z } from 'zod';
import { define, type Plan } from '../command';
import {
  Question, QuestionId, DealId, FindingId, QuestionStatus, Priority, Tombstone, Source, isRealDate, type Finding,
} from '../../domain/model';
import { editQuestionField, setQuestionStatus, setResponse, checkQuestion, type QuestionField } from '../../domain/transitions';
import { ok, fail, notFound, rejected } from '../../domain/result';
import { nextQuestionNumber, sharedNumbers, type State } from '../state';
import { snapshotTitle } from '../../domain/tombstoneTitle';
import { loggedResponse, sameWords } from '../../domain/importExport';
import { keepAside, otherCopies, type ShownNote } from './keptVersions';
import { AskOrigin, linksForAsk } from '../askSubmission';
import { changedElsewhere } from '../changedElsewhere';
import { repeatedId } from '../repeatedIds';
import { dealIdOf, scopeOfKey } from '../conversationScope';

const Field = z.enum(['text', 'askedBy', 'received', 'workstream', 'priority', 'respondedBy', 'responded'])
  .describe('Which field of the question to change');
const YMDorBlank = z.string().refine((v) => v === '' || isRealDate(v), 'Enter a real date as YYYY-MM-DD');

/**
 * Waited on by every change that gives a question a number in a deal, so two started together (an import while a question is
 * being added, say) never both take the same next number. Not a record: only the order changes wait in.
 */
export const numbering = (dealId: string) => `numbers:${dealId}`;

/** an item the deal's checklist holds: one of its item records, or a row the check listed (a deal checked before it had items of its own) */
const onChecklist = (state: State, dealId: string, id: string): boolean => {
  if (state.items[id]) return state.items[id].dealId === dealId;
  const rows = state.checklists[dealId]; return Array.isArray(rows) && rows.some((r) => r.id === id);
};

function hasDealAnswer(state: State, dealId: string, answerId: string): boolean {
  return Object.entries(state.threads).some(([key, messages]) => {
    const scope = scopeOfKey(key);
    return scope && dealIdOf(scope) === dealId
      && messages.some((message) => message.id === answerId && message.role === 'ai' && message.state === 'done');
  });
}

const createQuestionInput = z.object({
  dealId: DealId,
  text: z.string().default('').describe('The question as asked'),
  workstream: z.string().default('').describe('The workstream the question belongs to'),
  askedBy: z.string().default('').describe('Who asked it; the firm when left blank'),
  received: YMDorBlank.default('').describe('The date it was received, as YYYY-MM-DD, or blank'),
  linkedFinding: FindingId.optional().describe('The finding the question is about'),
  linkedItem: z.string().min(1).optional().describe('The id of the checklist item the question is for'),
  answerOrigin: z.string().min(1).optional().describe('The answer message id from ask or chats'),
  askOrigin: AskOrigin.optional().describe('Where the question is asked from; its links are worked out from it'),
});

export const CreateQuestion = define({
  name: 'CreateQuestion',
  description: 'Add a question to a deal\'s Q&A list, optionally linked to a finding or a checklist item',
  confirms: false,
  input: createQuestionInput,
  targets: (_s, i) => [numbering(i.dealId)],
  async prepare(store, { dealId, askOrigin }, { retained }) {
    // Retry from Home loads the deal's records, but does not read its checklist.
    if (askOrigin && (retained || !Array.isArray(store.get().checklists[dealId]))) {
      await store.refreshChecklist(dealId);
    }
  },
  plan(state, input, ctx) {
    const d = state.deals[input.dealId];
    if (!d) return fail(notFound('Deal not found', input.dealId));
    const origin = input.answerOrigin;
    if (origin && !hasDealAnswer(state, d.id, origin)) {
      return fail(notFound('Chat answer not found', origin));
    }
    const links = input.askOrigin ? linksForAsk(state, d.id, input.askOrigin) : ok(input);
    if (!links.ok) return links;
    const { linkedFinding, linkedItem, workstream } = links.value;
    if (linkedFinding && state.findings[linkedFinding]?.dealId !== d.id) {
      return fail(notFound('That finding is not on this deal', linkedFinding));
    }
    if (linkedItem && !onChecklist(state, d.id, linkedItem)) {
      return fail(notFound('That item is not on this deal’s checklist', linkedItem));
    }
    const id = ctx.ids.next('q');
    const q = Question.parse({
      linkedFinding,
      ...(origin ? { answerOrigin: origin } : {}),
      ...(linkedItem ? { linkedItem: { id: linkedItem } } : {}),
      id, dealId: d.id, rev: 0, createdAt: ctx.at, updatedAt: ctx.at,
      n: nextQuestionNumber(state, d.id), text: input.text, workstream,
      askedBy: input.askedBy || ctx.firm,   // a question made here is submitted by the firm, not by the person at the keyboard; who typed it is in the history
      received: input.received,
      priority: 'High',   // a question with no priority is High; a person can lower it
    });
    return ok({
      created: { id, number: q.n },
      dealId: d.id,
      upserts: [{ kind: 'question', record: q, expectedRev: null }],
      index: { dealId: d.id, add: [{ kind: 'question', id }] },
      audit: [{ kind: 'created', recordId: id, dealId: d.id }],
      inverse: { command: 'DeleteQuestion', input: { dealId: d.id, questionId: id } },
      message: 'Question added',
    });
  },
});

export const EditQuestionField = define({
  name: 'EditQuestionField',
  description: 'Change one field of a question, such as its text, who asked it, its dates or its priority',
  confirms: false,
  input: z.object({
    dealId: DealId,
    questionId: QuestionId,
    field: Field,
    value: z.string().describe('The new value; dates are YYYY-MM-DD and priority is High, Medium, Low or blank'),
  }),
  targets: (_s, i) => [i.questionId],
  plan(state, input, ctx) {
    const q = state.questions[input.questionId];
    if (!q || q.dealId !== input.dealId) return fail(notFound('Question not found', input.questionId));
    if ((input.field === 'received' || input.field === 'responded') && !YMDorBlank.safeParse(input.value).success) return fail(rejected('Enter a real date'));
    if (input.field === 'priority' && !Priority.safeParse(input.value).success) return fail(rejected('Priority is High, Medium or Low'));
    const r = editQuestionField(q, input.field as QuestionField, input.value, { at: ctx.at, actor: ctx.actor });
    if (!r.ok) return r;
    if (!r.value.audit.length) return ok({ upserts: [], audit: [] });
    const chk = checkQuestion(r.value.record); if (!chk.ok) return chk;
    return ok({
      dealId: q.dealId,
      upserts: [{ kind: 'question', record: r.value.record, expectedRev: q.rev }],
      audit: r.value.audit.map((a) => ({ ...a, kind: a.kind as any, recordId: q.id, dealId: q.dealId })),
      inverse: { command: 'EditQuestionField', input: { ...input, value: (q as any)[input.field] } },
    });
  },
});

/**
 * Two questions hold the same number (each was added on a different PC before either saw the other). A person picks
 * one of them and it takes the next free number. Only a question whose number is held twice can be renumbered.
 */
export const RenumberQuestion = define({
  name: 'RenumberQuestion',
  description: 'Give a question the next free number when another question holds the same number',
  confirms: false,
  input: z.object({ dealId: DealId, questionId: QuestionId }),
  targets: (_s, i) => [i.questionId, numbering(i.dealId)],
  plan(state, input, ctx) {
    const q = state.questions[input.questionId];
    if (!q || q.dealId !== input.dealId) return fail(notFound('Question not found', input.questionId));
    if (!sharedNumbers(state, q.dealId).has(q.n)) return fail(rejected(`Q${q.n} is the only question with that number`));
    const n = nextQuestionNumber(state, q.dealId);
    return ok({
      dealId: q.dealId,
      upserts: [{ kind: 'question', record: { ...q, n, updatedAt: ctx.at }, expectedRev: q.rev }],
      audit: [{ kind: 'edited', recordId: q.id, dealId: q.dealId, field: 'n', from: q.n, to: n, text: `Renumbered from Q${q.n} to Q${n}` }],
      inverse: { command: 'RestoreQuestionSnapshot', input: { dealId: q.dealId, questionId: q.id, snapshot: q } },
      message: `Q${q.n} is now Q${n}`,
    });
  },
});

export const SetQuestionStatus = define({
  name: 'SetQuestionStatus',
  description: 'Set a question to open, answered or closed',
  confirms: false,
  input: z.object({
    dealId: DealId,
    questionId: QuestionId,
    status: QuestionStatus.describe('The status to set: open, answered or closed'),
  }),
  targets: (_s, i) => [i.questionId],
  plan(state, input, ctx) {
    const q = state.questions[input.questionId];
    if (!q || q.dealId !== input.dealId) return fail(notFound('Question not found', input.questionId));
    const r = setQuestionStatus(q, input.status, { at: ctx.at, actor: ctx.actor });
    if (!r.ok) return r;
    if (!r.value.audit.length) return ok({ upserts: [], audit: [] });
    return ok({
      dealId: q.dealId,
      upserts: [{ kind: 'question', record: r.value.record, expectedRev: q.rev }],
      audit: r.value.audit.map((a) => ({ ...a, kind: a.kind as any, recordId: q.id, dealId: q.dealId })),
      inverse: { command: 'SetQuestionStatus', input: { ...input, status: q.status } },
      message: `Q${q.n} marked ${input.status}`,
    });
  },
});

/** A refusal naming the first question that a bulk change lists twice, or null when each is listed once (#1739). */
export function repeatedQuestionRefusal(state: Pick<State, 'questions'>, ids: readonly string[]) {
  const id = repeatedId(ids);
  if (id === undefined) return null;
  const number = state.questions[id]?.n;
  return rejected(`${number === undefined ? 'A question' : `Q${number}`} is listed twice`);
}

/**
 * Several questions' statuses set as one change with one Undo. Each question is checked as SetQuestionStatus checks
 * one. A refused move changes nothing. CloseSettledQuestions adds the checklist rule and uses this same status update
 * and inverse, so Undo can reopen questions even if the checklist has changed.
 */
export const SetQuestionsStatus = define({
  name: 'SetQuestionsStatus',
  description: 'Set the status of several questions in one change, with one Undo',
  confirms: false,
  input: z.object({
    dealId: DealId,
    set: z.array(z.object({
      questionId: QuestionId,
      status: QuestionStatus.describe('The status to set: open, answered or closed'),
    })).min(1).describe('The questions to change and the status each takes'),
  }),
  targets: (_s, i) => i.set.map((x) => x.questionId),
  plan(state, input, ctx) {
    const repeated = repeatedQuestionRefusal(state, input.set.map(({ questionId }) => questionId));
    if (repeated) return fail(repeated);
    const upserts = []; const audit = []; const back = [];
    for (const { questionId, status } of input.set) {
      const q = state.questions[questionId];
      if (!q || q.dealId !== input.dealId) return fail(notFound('A question is no longer here', questionId));
      const r = setQuestionStatus(q, status, { at: ctx.at, actor: ctx.actor });
      if (!r.ok) return fail(rejected(`Q${q.n}: ${r.error.message}`));
      if (!r.value.audit.length) continue;
      upserts.push({ kind: 'question' as const, record: r.value.record, expectedRev: q.rev });
      audit.push(...r.value.audit.map((a) => ({ ...a, kind: a.kind as any, recordId: q.id, dealId: q.dealId })));
      back.push({ questionId, status: q.status });
    }
    if (!upserts.length) return ok({ upserts: [], audit: [] });
    const closing = input.set.every((x) => x.status === 'closed');
    return ok({
      dealId: input.dealId, upserts, audit,
      inverse: { command: 'SetQuestionsStatus', input: { dealId: input.dealId, set: back } },
      message: `${upserts.length.toLocaleString('en-US')} question${upserts.length === 1 ? '' : 's'} ${closing ? 'closed' : 'changed'}`,
    });
  },
});

/** Use the existing response field's empty-value rule while keeping exact nonblank text (#1739). */
export const responseText = (text: string): string => text.trim() ? text : '';

/** #287: Edits of a sourced draft can keep its annotations, but never reinterpret its quoted prefix. */
function editedDraftResponse(question: Question, text: string, before: string) {
  const provenance = question.provenance;
  const sources = provenance?.sources ?? [];
  const sourcedDraft = appWritten(provenance?.origin) && sources.length > 0;
  if (sourcedDraft) {
    const introduced = newInvalidMarker(question.response, text, sources.length);
    if (introduced !== undefined) return fail(rejected(markerProblem(introduced)));
    const after = loggedResponse({ response: text, provenance });
    const keepsDraftWords = after !== text && sameWords(after, before);
    if (keepsDraftWords) {
      // A literal moved out of the quote becomes a citation if the edit keeps draft provenance (#287).
      const prefix = sources[0]?.draftCitationPrefixLength;
      const start = draftCitationStart(text, prefix);
      const oldStart = draftCitationStart(question.response, prefix);
      const bad = prefix
        ? newInvalidMarker(question.response.slice(oldStart), text.slice(start), sources.length) : undefined;
      return bad === undefined ? ok({ text, provenance }) : fail(rejected(markerProblem(bad)));
    }
  }
  const keepsEarlierWords = provenance && provenance.origin !== 'human' && sameWords(text, before);
  if (keepsEarlierWords) {
    // The typed spacing is kept and the citation markers stay where they were (#1215, #288).
    const kept = carryMarkers(question.response, text, sources[0]?.draftCitationPrefixLength);
    return ok({ text: kept, provenance });
  }
  return ok(undefined);
}

/** #288: typing the stored response, or its marker-free form as a Q&A cell shows it, changes nothing. */
function keepsStoredResponse(q: Question, text: string, plain: string): boolean {
  return q.response === text || plain === text;
}

/** A person types or clears a response. Linked finding is marked/unmarked in the same transaction. */
export const SetResponse = define({
  name: 'SetResponse',
  description: 'Type or clear a question\'s response',
  confirms: false,
  input: z.object({
    dealId: DealId,
    questionId: QuestionId,
    response: z.string().describe('The response text; blank clears the response'),
  }),
  targets: (s, i) => { const q = s.questions[i.questionId]; return q?.linkedFinding ? [i.questionId, q.linkedFinding] : [i.questionId]; },
  plan(state, input, ctx) {
    const q = state.questions[input.questionId];
    if (!q || q.dealId !== input.dealId) return fail(notFound('Question not found', input.questionId));
    const linked = q.linkedFinding ? state.findings[q.linkedFinding] : undefined;
    if (linked && linked.dealId !== input.dealId) return fail(notFound('Finding not found', linked.id));
    const text = responseText(input.response);
    const before = loggedResponse(q);
    if (keepsStoredResponse(q, text, before)) return ok({ upserts: [], audit: [], message: 'Response unchanged' });
    const edit = editedDraftResponse(q, text, before);
    if (!edit.ok) return edit;
    const human = { origin: 'human' as const, sources: [], actor: ctx.actor, at: ctx.at };
    const prov = text ? (edit.value?.provenance ?? human) : undefined;
    const r = setResponse(q, edit.value?.text ?? text, prov, linked, { at: ctx.at, actor: ctx.actor });
    if (!r.ok) return r;
    if (!checkQuestion(r.value.question.record).ok) {
      return fail(rejected('This question is marked Answered. Change its status before clearing the response'));
    }
    const upserts: Plan['upserts'] = [{ kind: 'question', record: r.value.question.record, expectedRev: q.rev }];
    const audit: any[] = r.value.question.audit.map((a) => ({ ...a, recordId: q.id, dealId: q.dealId }));
    const changedFinding = r.value.finding && linked ? linked : null;
    if (r.value.finding && linked) {
      upserts.push({ kind: 'finding', record: r.value.finding.record, expectedRev: linked.rev });
      audit.push(...r.value.finding.audit.map((a) => ({
        ...a, recordId: linked.id, dealId: q.dealId, ref: { questionId: q.id },
      })));
    }
    const undo = responseUndo(q, r.value.question.record.response, changedFinding, !!edit.value);
    return ok({ dealId: q.dealId, upserts, audit, ...undo });
  },
});

function responseUndo(
  question: Question, text: string, finding: Finding | null, keptOrigin: boolean | undefined,
): Pick<Plan, 'inverse' | 'message' | 'alwaysSay'> {
  const { dealId, id: questionId, response, provenance, n } = question;
  const lostOrigin = provenance && provenance.origin !== 'human' && !keptOrigin;
  // Undo restores the whole snapshot when removing a response, changing a mark, or dropping a draft's origin.
  const inverse = !text || finding || lostOrigin
    ? { command: 'RestoreQuestionSnapshot', input: { dealId, questionId, snapshot: question, finding } }
    : { command: 'SetResponse', input: { dealId, questionId, response } };
  return text ? { inverse } : { inverse, message: `Response removed from Q${n}`, alwaysSay: true };
}

export const DeleteQuestion = define({
  name: 'DeleteQuestion',
  description: 'Delete a question; it can be restored from Deleted',
  // The host asks for approval before deleting a question.
  confirms: true,
  input: z.object({ dealId: DealId, questionId: QuestionId }),
  targets: (_s, i) => [i.questionId],
  plan(state, input, ctx) {
    const q = state.questions[input.questionId];
    if (!q || q.dealId !== input.dealId) return fail(notFound('Question not found', input.questionId));
    const tomb = Tombstone.parse({
      kind: 'question', dealId: q.dealId, id: q.id, title: snapshotTitle(q),
      at: ctx.at, actor: ctx.actor, snapshot: q,
    });
    return ok({
      dealId: q.dealId,
      upserts: [{ kind: 'tombstone', record: tomb, expectedRev: null }],
      removes: [{ kind: 'question', id: q.id, rev: q.rev }],
      index: { dealId: q.dealId, remove: [{ kind: 'question', id: q.id }], add: [{ kind: 'tombstone', id: q.id }] },
      audit: [{ kind: 'deleted', recordId: q.id, dealId: q.dealId }],
      inverse: { command: 'RestoreQuestion', input: { dealId: q.dealId, questionId: q.id } },
      message: `Q${q.n} deleted`,
    });
  },
});

export const RestoreQuestion = define({
  name: 'RestoreQuestion',
  description: 'Put a deleted question back',
  confirms: false,
  // `copy`: which deletion note's copy to bring back, when two PCs deleted different words; the others become entries under Deleted
  input: z.object({
    dealId: DealId,
    questionId: QuestionId,
    copy: z.string().optional().describe('Which copy to bring back when two PCs deleted different words'),
  }),
  targets: (_s, i) => [i.questionId],
  plan(state, input, ctx) {
    const t = state.tombstones[input.questionId] as ShownNote | undefined;
    if (!t || t.kind !== 'question' || t.dealId !== input.dealId) return fail(notFound('Nothing to restore', input.questionId));
    const snap = input.copy ? t.copies?.find((c) => c.ver === input.copy)?.snapshot : t.snapshot;
    if (!snap) return fail(notFound('That copy is no longer here', input.questionId));
    const q = Question.parse({ ...(snap as object), id: t.id, updatedAt: ctx.at });
    // a number another question holds now is shared again, as it was before the delete; both are marked (#13)
    const others = keepAside('question', q.dealId, q.id, otherCopies(t, q), [q], state.tombstones);
    return ok({
      dealId: q.dealId,
      upserts: [{ kind: 'question', record: q, expectedRev: null }, ...others.upserts],
      removes: [{ kind: 'tombstone', id: q.id, rev: null }],
      index: { dealId: q.dealId, add: [{ kind: 'question', id: q.id }, ...others.ids.map((id) => ({ kind: 'tombstone' as const, id }))], remove: [{ kind: 'tombstone', id: q.id }] },
      audit: [{ kind: 'restored', recordId: q.id, dealId: q.dealId }],
      inverse: { command: 'DeleteQuestion', input: { dealId: input.dealId, questionId: input.questionId } },
      message: `Q${q.n} restored`,
    });
  },
});

const useAsResponseInput = z.object({
  dealId: DealId,
  questionId: QuestionId,
  sources: z.array(Source).default([]).describe('The documents the answer cites'),
  text: z.string().refine((v) => v.trim() !== '', 'Nothing written')   // kept as given, edge spaces included
    .describe('The answer\'s text'),
  over: z.string().optional().describe('The response the person agreed to replace; refused if it has changed since'),
});

/** An answer from a conversation becomes the question's response. Status stays as it is: a person sets that. */
export const UseAsResponse = define({
  name: 'UseAsResponse',
  description: 'Use an answer from a conversation as a question\'s response',
  // The catalog asks first when the question already has a response to replace.
  confirms: true,
  input: useAsResponseInput,
  targets: (s, i) => { const q = s.questions[i.questionId]; return q?.linkedFinding ? [i.questionId, q.linkedFinding] : [i.questionId]; },
  plan(state, input, ctx) {
    const q = state.questions[input.questionId];
    if (!q || q.dealId !== input.dealId) return fail(notFound('Question not found', input.questionId));
    // A response changed after the confirmation is a different response, including on Retry.
    const current = responseText(q.response);
    if (input.over !== undefined && input.over !== current) {
      return fail(changedElsewhere('rejected', {
        recordId: q.id, intent: input.text, base: input.over, current,
      }));
    }
    const linked = q.linkedFinding ? state.findings[q.linkedFinding] : undefined;
    const r = setResponse(q, input.text, { origin: 'chat', sources: input.sources, actor: ctx.actor, at: ctx.at }, linked, { at: ctx.at, actor: ctx.actor });
    if (!r.ok) return r;
    const { draft: _d, ...rec } = r.value.question.record;
    const upserts: any[] = [{ kind: 'question', record: rec, expectedRev: q.rev }];
    const audit: any[] = r.value.question.audit.map((a) => ({ ...a, recordId: q.id, dealId: q.dealId }));
    if (r.value.finding && linked) { upserts.push({ kind: 'finding', record: r.value.finding.record, expectedRev: linked.rev }); audit.push(...r.value.finding.audit.map((a) => ({ ...a, recordId: linked.id, dealId: q.dealId, ref: { questionId: q.id } }))); }
    return ok({ dealId: q.dealId, upserts, audit, inverse: { command: 'RestoreQuestionSnapshot', input: { dealId: q.dealId, questionId: q.id, snapshot: q, finding: r.value.finding && linked ? linked : null } }, message: q.response.trim() ? `Response to Q${q.n} replaced` : `Response recorded on Q${q.n}` });
  },
});
