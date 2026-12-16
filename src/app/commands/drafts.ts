/**
 * Drafts: the AI answers one question from the deal's documents. Two phases:
 *   RequestDraft  — commits a pending draft stamped with this operation's id, then runs the AI call as an effect
 *   ApplyDraft    — commits the result, but only if the question still carries that request id
 * so a late or superseded response can never land on a question that moved on. A draft remembers
 * the wording it answered; once the wording changes it is stale and can only be redrafted or discarded.
 */
import { citedFromModel } from '../../domain/cite';
import { type Cited, cited, CitedValue, plainCited, sameCited } from '../../domain/citedValue';
import type { State } from '../state';
import { settled } from '../settled';
import { TEXT_MAX } from '../../domain/importExport';
import { z } from 'zod';
import { define, type AuditDraft, type Plan, type PlanCtx } from '../command';
import {
  Draft, Question, QuestionId, DealId, Source, wordingHash, localYmd, Finding, type Deal, type Operation,
} from '../../domain/model';
import { setResponse, setQuestionStatus, isDraftStale } from '../../domain/transitions';
import { errorText, failureText, ok, fail, notFound, rejected, type Result } from '../../domain/result';
import { changedElsewhere } from '../changedElsewhere';
import { DRAFT_ENDED, endedError } from '../draftEnded';
import { recordFailure } from '../failureLog';
import { noted } from '../../ports/errorNotes';
import { cutByStop } from '../../backend/stopped';
import type { DraftReply, MemoryChange, Services } from '../../ports';
import { ApplyAgentMemory, applyMemoryChanges, memoryChangesInput } from './dealMemory';

const TOO_LONG = 'The drafted response is longer than one cell holds, so it was not kept';

/** Keep a failed draft's cause in the failure log (when on); says so if the log itself could not be written. */
function logDraftFailure(services: Services, questionId: string, cause: string): string {
  const kept = recordFailure(services.failures, { at: services.clock.now(), what: 'draft', id: questionId, cause });
  if (kept.ok) return '';
  noted(kept.error, 'writing the draft failure log');
  return ` (the failure log could not be written: ${failureText(kept.error)})`;
}

/**
 * A draft whose reply could not be saved is a failed draft: its refusal goes to the failure log (when on).
 * Returns the reason to show, with a note if the log itself could not be written.
 */
export function unsavedDraftWhy(services: Services, reply: { cmd: { name: string }; input: unknown; why?: string }) {
  if (reply.cmd.name !== 'ApplyDraft') return reply.why;
  const { questionId } = reply.input as { questionId: string };
  const unwritten = logDraftFailure(services, questionId, endedError(undefined, reply.why));
  return unwritten ? `${reply.why ?? DRAFT_ENDED}${unwritten}` : reply.why;
}

/**
 * #2009: a draft its stop ended (a draft all stopped with its request, or `stop host`) is not a provider failure:
 * nothing is logged, and the question shows the draft as ended with the stop's reason, so the next draft all asks for
 * it again.
 */
function endedByStop(
  input: { dealId: string; questionId: string; requestOpId: string; batchId?: string },
  reason: unknown, memory: DraftMemory,
) {
  const error = `${DRAFT_ENDED}: ${errorText(reason)}`;
  return { command: 'ApplyDraft', input: { ...input, result: { status: 'failed' as const, error, ...memory } } };
}

type DraftMemory = { memory?: MemoryChange[]; memoryNotes?: string[] };

function unfinishedDraftMemory(memory: DraftMemory | undefined): DraftMemory {
  if (!memory?.memory?.length && !memory?.memoryNotes?.length) return {};
  const note = 'The draft did not finish. Accepted memory changes were kept.';
  return { ...memory, memoryNotes: [...memory.memoryNotes ?? [], note] };
}

const Target = z.object({ dealId: DealId, questionId: QuestionId });

function liveQuestion(state: any, input: { dealId: string; questionId: string }) {
  const q: Question | undefined = state.questions[input.questionId];
  if (!q || q.dealId !== input.dealId) return null;
  return q;
}

/** Keep one ready draft, without carrying its request state or nesting its own predecessor. */
function previousReadyDraft(draft: Draft | undefined): Draft['earlier'] {
  if (draft?.status !== 'found') return draft?.earlier;
  const { text, sources, forWording } = draft;
  return { text, sources, forWording };
}

/** Draft from Documents is offered, and RequestDraft accepts, only an open question with text. */
export const canRequestDraft = (q: Question) => q.status === 'open' && !!q.text.trim();

export const RequestDraft = define({
  name: 'RequestDraft',
  description: 'Ask the model to draft a response to a question from the deal\'s documents',
  confirms: false,
  // the model is not the person's choice: drafts are routed (see ai.ts). A question with a response can be drafted: the draft
  // waits beside it and replaces it only when the person says so. `empty`: Draft all's request, for a
  // question with no response only; one saved while it waited is left alone
  input: Target.extend({
    empty: z.boolean().optional().describe('True when asked for by Draft all, for a question with no response only'),
    batchId: z.string().optional().describe('The Draft all run that requested this draft'),
  }),
  targets: (_s, i) => [i.questionId],
  plan(state, input, ctx) {
    const q = liveQuestion(state, input);
    if (!q) return fail(notFound('Question not found', input.questionId));
    const hasResponse = !!plainCited(q.response).trim();
    const skipsAnswered = input.empty && hasResponse;
    if (skipsAnswered) return fail(rejected('This question already has a response'));
    if (!canRequestDraft(q)) return fail(rejected(q.status !== 'open' ? 'Only an open question can be drafted'
      : 'Write the question first'));
    const earlier = previousReadyDraft(q.draft);
    const draft: Draft = {
      status: 'pending', text: '', sources: [], forWording: wordingHash(q.text), opId: ctx.opId, at: ctx.at,
      ...(earlier ? { earlier } : {}),
    };
    const next: Question = { ...q, draft, updatedAt: ctx.at };
    const { dealId, questionId, batchId } = input;
    const text = q.text;
    const requestOpId = ctx.opId;
    return ok({
      dealId: q.dealId,
      upserts: [{ kind: 'question', record: next, expectedRev: q.rev }],
      audit: [],
      effect: async (services) => {
        const r = await settled(() => services.ai.draft({ dealId, questionId, questionText: text }));
        const target = { dealId, questionId, requestOpId, batchId };
        const memory = r.ok ? {} : unfinishedDraftMemory(r.error.agentMemory);
        const stop = cutByStop(r);
        if (stop) return endedByStop(target, stop.reason, memory);
        const cause = r.ok ? null : failureText(r.error);
        const logUnwritten = cause ? logDraftFailure(services, questionId, cause) : '';
        const result = r.ok ? r.value : {
          status: 'failed' as const, error: failureText(r.error) + logUnwritten, ...memory,
        };
        return { command: 'ApplyDraft', input: { ...target, result } };
      },
    });
  },
});

export function composeDraftText(reply: DraftReply): Cited {
  const own = citedFromModel(reply.text, reply.sources.length);
  if (!reply.quotation) return own;
  if (!reply.text) return reply.quotation;
  const pieces = typeof own === 'string' ? [own] : own;
  return cited([reply.quotation + '\n\n', ...pieces]);
}

const DraftMemoryInput = z.object({
  memory: memoryChangesInput.optional(),
  memoryNotes: z.array(z.string()).optional().describe('Notes from opening and updating deal memory'),
});

export const ApplyDraft = define({
  name: 'ApplyDraft',
  description: 'Write the model\'s draft response beside a question, unless the request has been superseded',
  confirms: false,
  input: Target.extend({
    requestOpId: z.string().describe('The operation that asked for the draft'),
    batchId: z.string().optional().describe('The Draft all run that requested this draft'),
    result: z.union([
      z.object({
        status: z.enum(['found', 'none']).describe('Whether the documents answered the question'),
        text: z.string().describe('The fitted model response'),
        quotation: z.string().optional().describe('Literal quotations from earlier responses'),
        sources: z.array(Source).describe('The documents the draft cites'),
      }).extend(DraftMemoryInput.shape),
      z.object({
        status: z.literal('failed').describe('The draft could not be made'),
        error: z.string().optional().describe('Why it failed'),
      }).extend(DraftMemoryInput.shape),
    ]).describe('The model\'s reply'),
  }),
  targets: (_s, i) => i.result.memory?.length ? [i.questionId, i.dealId] : [i.questionId],
  plan(state, input, ctx) {
    const memory = planDraftMemory(state, input, ctx);
    if (!memory.ok) return memory;
    const q = liveQuestion(state, input);
    if (!q?.draft || q.draft.opId !== input.requestOpId) return memory;
    // A late failure cannot downgrade a written reply. A failed request can still receive its reply.
    if (q.draft.status === 'found' || (q.draft.status === 'none' && input.result.status !== 'failed')) return memory;
    const r = input.result;
    // a draft longer than one cell holds is a failed draft, to try again: it is never cut
    const text = r.status === 'failed' ? '' : composeDraftText(r);
    const tooLong = plainCited(text).length > TEXT_MAX;
    const { earlier, forWording, opId } = q.draft;
    const draft = r.status === 'failed' || tooLong
      ? { ...q.draft, status: 'failed' as const, error: r.status === 'failed' ? r.error : TOO_LONG }
      : { status: r.status, text, sources: r.sources, forWording, opId, ...(earlier ? { earlier } : {}) };
    return ok({
      ...memory.value,
      dealId: q.dealId,
      upserts: [
        ...memory.value.upserts,
        { kind: 'question', record: { ...q, draft, updatedAt: ctx.at }, expectedRev: q.rev },
      ],
      ...(tooLong ? { effect: async (services: Services) => {
        logDraftFailure(services, q.id, TOO_LONG);
        return null;
      } } : {}),
    });
  },
});

type DraftResultInput = z.output<typeof ApplyDraft.input>;

function planDraftMemory(state: State, input: DraftResultInput, ctx: PlanCtx): Result<Plan> {
  const { dealId, batchId, requestOpId, result } = input;
  if (!result.memory?.length || !state.deals[dealId]) return ok({ upserts: [], audit: [] });
  const replies = completedDraftReplies(state);
  if (replies.some(({ input }) => input.requestOpId === requestOpId && input.result.memory?.length)) {
    return ok({ upserts: [], audit: [] });
  }
  const planned = ApplyAgentMemory.plan(state, { dealId, changes: result.memory }, ctx);
  if (!planned.ok || !planned.value.inverse) return planned;
  const plan = { ...planned.value, undoRecords: [dealId] };
  const { inverse } = planned.value;
  if (!batchId) return ok(plan);
  const earlier = replies.filter(({ op, input }) => op.inverse && input.batchId === batchId)
    .sort((left, right) => draftMemoryRev(left.op, dealId) - draftMemoryRev(right.op, dealId));
  return ok({ ...plan, inverse: batchMemoryUndo(earlier, state.deals[dealId], inverse), message: undefined });
}

function completedDraftReplies(state: State) {
  return Object.values(state.ops).flatMap((op) => op.state === 'succeeded' && op.command === 'ApplyDraft'
    ? [{ op, input: op.input as DraftResultInput }] : []);
}

/** Keep memory receipts during a batch and keep its current Undo available after completion. */
export function keepDraftMemoryReceipt(state: State, op: Operation, activeBatches: ReadonlySet<string>) {
  if (op.command !== 'ApplyDraft' || op.state !== 'succeeded') return false;
  const { batchId, dealId, result } = op.input as DraftResultInput;
  if (!batchId || (!result.memory?.length && !result.memoryNotes?.length)) return false;
  return activeBatches.has(batchId) || (!!op.inverse && draftMemoryRev(op, dealId) === state.deals[dealId]?.rev);
}

function draftMemoryRev(op: Operation, dealId: string) {
  return op.resultRevs?.[dealId] ?? 0;
}

/** ApplyDraft commits each answer with its memory; the latest batch receipt takes back the batch's changes. */
function batchMemoryUndo(
  earlier: ReturnType<typeof completedDraftReplies>, deal: Deal, inverse: NonNullable<Plan['inverse']>,
) {
  const previous = earlier.at(-1)?.op;
  const baseline = (previous?.inverse?.input as { memory?: Deal['memory'] } | undefined)?.memory;
  if (!previous || !baseline) return inverse;
  const snapshot = inverse.input as { memory: Deal['memory'] };
  const memory = draftMemoryRev(previous, deal.id) === deal.rev
    ? baseline : restoreBatchTopics(deal.memory, baseline, earlier);
  return { ...inverse, input: { ...snapshot, memory } };
}

/** A topic edited after the batch last wrote it belongs to the person when Undo restores the rest. */
function restoreBatchTopics(
  current: Deal['memory'], baseline: Deal['memory'], earlier: ReturnType<typeof completedDraftReplies>,
) {
  const last = new Map<string, string | null>();
  for (const { input } of earlier) {
    for (const { topic, text } of input.result.memory ?? []) last.set(topic, text);
  }
  const now = new Map(current.map(({ topic, text }) => [topic, text]));
  const before = new Map(baseline.map(({ topic, text }) => [topic, text]));
  const restore = [...last].flatMap(([topic, text]) => (now.get(topic) ?? null) === text
    ? [{ topic, text: before.get(topic) ?? null }] : []);
  return applyMemoryChanges(current, restore);
}

export function draftMemoryReceipt(state: State, key: { requestOpId: string } | { batchId: string }) {
  const topics = new Set<string>();
  const notes = new Set<string>();
  let latest: { id: string; rev: number } | undefined;
  for (const { op, input } of completedDraftReplies(state)) {
    if ('batchId' in key ? input.batchId !== key.batchId : input.requestOpId !== key.requestOpId) continue;
    for (const { topic } of input.result.memory ?? []) topics.add(topic);
    for (const note of input.result.memoryNotes ?? []) notes.add(note);
    const rev = draftMemoryRev(op, input.dealId);
    if (op.inverse && rev > (latest?.rev ?? 0)) latest = { id: op.id, rev };
  }
  return {
    ...(topics.size ? { memoryTopics: [...topics] } : {}),
    ...(notes.size ? { memoryNotes: [...notes] } : {}),
    ...(latest ? { undoOpId: latest.id } : {}),
  };
}

/**
 * Drafts left pending by a session that ended before the answer came back are retryable, not stuck. The store passes
 * every request it cannot be sure has ended (its own, another live Store's, another PC's recent one) as live.
 */
export const RecoverDrafts = define({
  name: 'RecoverDrafts',
  description: 'Mark as failed the drafts left pending by a session that ended, so that they can be tried again',
  confirms: false,
  input: z.object({
    dealId: DealId,
    liveRequestIds: z.array(z.string()).describe('The requests that may still be running, which are left alone'),
  }),
  targets: (s, i) => Object.values(s.questions as Record<string, Question>).filter((q) => q.dealId === i.dealId && q.draft?.status === 'pending' && !i.liveRequestIds.includes(q.draft.opId ?? '')).map((q) => q.id),
  plan(state, input, ctx) {
    const qs = Object.values(state.questions).filter((q) => q.dealId === input.dealId && q.draft?.status === 'pending' && !input.liveRequestIds.includes(q.draft.opId ?? ''));
    const upserts = qs.map((q) => ({
      kind: 'question' as const,
      record: { ...q, draft: { ...q.draft!, status: 'failed' as const, error: DRAFT_ENDED }, updatedAt: ctx.at },
      expectedRev: q.rev,
    }));
    return ok({ dealId: input.dealId, upserts, audit: [] });
  },
});

export const DiscardDraft = define({
  name: 'DiscardDraft',
  description: 'Throw away a question\'s draft response',
  confirms: false,
  input: Target,
  targets: (_s, i) => [i.questionId],
  plan(state, input, ctx) {
    const q = liveQuestion(state, input);
    if (!q) return fail(notFound('Question not found', input.questionId));
    if (!q.draft) return ok({ upserts: [], audit: [] });
    const { draft: _d, ...rest } = q;
    return ok({
      dealId: q.dealId,
      upserts: [{ kind: 'question', record: { ...rest, updatedAt: ctx.at }, expectedRev: q.rev }],
      audit: [],
      inverse: { command: 'RestoreQuestionSnapshot', input: { dealId: q.dealId, questionId: q.id, snapshot: q } },
      message: 'Draft discarded',
    });
  },
});

/**
 * Keep the original draft for Undo. Only the accepted copy drops absence evidence when the draft has sources (#2062).
 */
function acceptedDraftText(draft: Draft): Cited {
  if (typeof draft.text === 'string') return draft.text;
  if (!draft.sources.length) return draft.text;
  return cited(draft.text.filter((part) => typeof part === 'string' || !('absent' in part)));
}

export const AcceptDraft = define({
    name: 'AcceptDraft',
    description: 'Use a question\'s draft as its response, marking the question answered if it is open',
    // Taking a draft over an existing response requires approval.
    confirms: true,
    // `replace`: the person confirmed the draft goes in place of the response already there; Undo brings it back
    // `over`: the response the person confirmed replacing. One that changed since (a coworker's, synced in) is not replaced
    input: Target.extend({
      replace: z.boolean().optional()
        .describe('True when the person agreed that the draft replaces the response there'),
      over: CitedValue.optional()
        .describe('The response the person agreed to replace; refused if it has changed since'),
    }),
    targets: (s, i) => { const q = (s.questions as Record<string, Question>)[i.questionId]; return q?.linkedFinding ? [i.questionId, q.linkedFinding] : [i.questionId]; },
    plan(state, input, ctx) {
      const q = liveQuestion(state, input);
      if (!q) return fail(notFound('Question not found', input.questionId));
      if (!q.draft || q.draft.status !== 'found') {
        return fail(rejected('There is no draft to take', q.id));
      }
      if (isDraftStale(q)) {
        const message = 'The question changed since this was drafted; draft it again';
        return fail(rejected(message, q.id));
      }
      const hasResponse = !!plainCited(q.response).trim();
      const needsReplacement = hasResponse && !input.replace;
      if (needsReplacement) {
        return fail(rejected('This question already has a response', q.id));
      }
      const over = input.over ?? q.response;
      if (!sameCited(over, q.response)) {
        return fail(changedElsewhere('conflict', {
          recordId: q.id, intent: plainCited(q.draft.text), base: plainCited(over),
          current: plainCited(q.response),
        }));
      }
      const linked = q.linkedFinding ? state.findings[q.linkedFinding] : undefined;
      const prov = {
        origin: 'ai' as const, sources: q.draft.sources, actor: ctx.actor, at: ctx.at,
      };
      const response = acceptedDraftText(q.draft);
      const r1 = setResponse(q, response, prov, linked, { at: ctx.at, actor: ctx.actor });
      if (!r1.ok) return r1;
      const withResp: Question = { ...r1.value.question.record, respondedBy: ctx.firm, responded: localYmd(ctx.at) };
      // Only an open question is marked Answered. One a person closed while it was being drafted keeps the status they
      // set, and the draft is still theirs to take: a coworker's close never throws the work away.
      const r2 = q.status === 'open'
        ? setQuestionStatus(withResp, 'answered', ctx) : ok({ record: withResp, audit: [] });
      if (!r2.ok) return r2;
      const { draft: _d, ...final } = r2.value.record;
      const upserts: Plan['upserts'] = [{ kind: 'question', record: final, expectedRev: q.rev }];
      const audit = [...r1.value.question.audit, ...r2.value.audit].map((entry) => ({
        ...entry, recordId: q.id, dealId: q.dealId,
      }));
      const linkedChange = r1.value.finding;
      const finding = linkedChange ? linked : undefined;
      const updatesFinding = linkedChange && finding;
      if (updatesFinding) {
        upserts.push({ kind: 'finding', record: linkedChange.record, expectedRev: finding.rev });
        audit.push(...linkedChange.audit.map((entry) => ({
          ...entry, recordId: finding.id, dealId: q.dealId, ref: { questionId: q.id },
        })));
      }
      return ok({
        dealId: q.dealId, upserts, audit,
        // the linked finding as it was, so Undo of a draft used in place of a response puts its mark back too
        inverse: {
          command: 'RestoreQuestionSnapshot',
          input: { dealId: q.dealId, questionId: q.id, snapshot: q, finding: finding ?? null },
        },
        message: hasResponse ? `Response to Q${q.n} replaced` : `Response recorded on Q${q.n}`,
        alwaysSay: !!input.replace,   // A replacement reports its own refusal and still offers Undo.
      });
    },
});

/** Restore an observed mark, or derive it only when the snapshot adds or withdraws a response (#2062). */
function restoreFindingMark(
  question: Question, snapshot: Question, linked: Finding | undefined, observed: Finding | null | undefined,
  ctx: PlanCtx, changes: Pick<Plan, 'upserts' | 'audit'>,
) {
  if (!linked) return ok(undefined);
  const ref = { questionId: question.id };
  if (observed !== undefined) {
    if (!observed) return ok(undefined);
    const record = { ...observed, rev: linked.rev, updatedAt: ctx.at };
    changes.upserts.push({ kind: 'finding', record, expectedRev: linked.rev });
    changes.audit.push({ kind: 'edited', recordId: linked.id, dealId: question.dealId, text: 'Restored', ref });
    return ok(undefined);
  }
  const hadResponse = !!plainCited(question.response).trim();
  const restoresResponse = !!plainCited(snapshot.response).trim();
  if (hadResponse === restoresResponse) return ok(undefined);
  const changed = setResponse(question, snapshot.response, snapshot.provenance, linked, ctx);
  if (!changed.ok) return changed;
  const finding = changed.value.finding;
  if (!finding) return ok(undefined);
  changes.upserts.push({ kind: 'finding', record: finding.record, expectedRev: linked.rev });
  changes.audit.push(...finding.audit.map((entry) => ({
    ...entry, kind: entry.kind as AuditDraft['kind'], recordId: linked.id, dealId: question.dealId, ref,
  })));
  return ok(undefined);
}

/** Generic inverse: put a question back exactly as it was, reversing the linked finding's mark if the response changed. */
export const RestoreQuestionSnapshot = define({
  name: 'RestoreQuestionSnapshot',
  description: 'Put a question back as it was, which is how Undo takes back a change to it',
  confirms: false,
  /** `finding`: the linked finding exactly as it was before the action being undone, or null when that action left it alone. Absent: the mark is worked out from the response, as before. */
  input: Target.extend({
    snapshot: Question.describe('The question as it was'),
    finding: Finding.nullable().optional().describe('The linked finding as it was, or null when it was left alone'),
  }),
  targets: (s, i) => { const q = (s.questions as Record<string, Question>)[i.questionId]; return q?.linkedFinding ? [i.questionId, q.linkedFinding] : [i.questionId]; },
  plan(state, input, ctx) {
    const q = liveQuestion(state, input);
    if (!q) return fail(notFound('Question not found', input.questionId));
    const snap = input.snapshot;
    if (snap.id !== q.id || snap.dealId !== q.dealId) {
      const message = 'Snapshot does not match this question';
      return fail(rejected(message, q.id));
    }
    const record = { ...snap, rev: q.rev, updatedAt: ctx.at };
    const upserts: Plan['upserts'] = [{ kind: 'question', record, expectedRev: q.rev }];
    const audit: AuditDraft[] = [{ kind: 'edited', recordId: q.id, dealId: q.dealId, text: 'Restored' }];
    const linked = q.linkedFinding ? state.findings[q.linkedFinding] : undefined;
    const restored = restoreFindingMark(q, snap, linked, input.finding, ctx, { upserts, audit });
    if (!restored.ok) return restored;
    return ok({
      dealId: q.dealId, upserts, audit,
      inverse: { command: 'RestoreQuestionSnapshot', input: { dealId: q.dealId, questionId: q.id, snapshot: q } },
    });
  },
});
