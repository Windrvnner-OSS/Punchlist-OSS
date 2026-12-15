/**
 * Drafts: the AI answers one question from the deal's documents. Two phases:
 *   RequestDraft  — commits a pending draft stamped with this operation's id, then runs the AI call as an effect
 *   ApplyDraft    — commits the result, but only if the question still carries that request id
 * so a late or superseded response can never land on a question that moved on. A draft remembers
 * the wording it answered; once the wording changes it is stale and can only be redrafted or discarded.
 */
import { citedFromModel } from '../../domain/cite';
import { type Cited, cited, CitedValue, plainCited, sameCited } from '../../domain/citedValue';
import { settled } from '../settled';
import { TEXT_MAX } from '../../domain/importExport';
import { z } from 'zod';
import { define, type AuditDraft, type Plan, type PlanCtx } from '../command';
import { Draft, Question, QuestionId, DealId, Source, wordingHash, localYmd, Finding } from '../../domain/model';
import { setResponse, setQuestionStatus, isDraftStale } from '../../domain/transitions';
import { errorText, failureText, ok, fail, notFound, rejected } from '../../domain/result';
import { changedElsewhere } from '../changedElsewhere';
import { DRAFT_ENDED, endedError } from '../draftEnded';
import { recordFailure } from '../failureLog';
import { noted } from '../../ports/errorNotes';
import { cutByStop } from '../../backend/stopped';
import type { DraftReply, Services } from '../../ports';
import { memoryChangesInput } from './dealMemory';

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
const endedByStop = (input: { dealId: string; questionId: string; requestOpId: string }, reason: unknown) => {
  const error = `${DRAFT_ENDED}: ${errorText(reason)}`;
  return { command: 'ApplyDraft', input: { ...input, result: { status: 'failed' as const, error } } };
};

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
    const { dealId, questionId } = input;
    const text = q.text;
    const requestOpId = ctx.opId;
    return ok({
      dealId: q.dealId,
      upserts: [{ kind: 'question', record: next, expectedRev: q.rev }],
      audit: [],
      effect: async (services) => {
        const r = await settled(() => services.ai.draft({ dealId, questionId, questionText: text }));
        const stop = cutByStop(r);
        if (stop) return endedByStop({ dealId, questionId, requestOpId }, stop.reason);
        const cause = r.ok ? null : failureText(r.error);
        const logUnwritten = cause ? logDraftFailure(services, questionId, cause) : '';
        const result = r.ok ? r.value : { status: 'failed' as const, error: failureText(r.error) + logUnwritten };
        return { command: 'ApplyDraft', input: { dealId, questionId, requestOpId, result } };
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

export const ApplyDraft = define({
  name: 'ApplyDraft',
  description: 'Write the model\'s draft response beside a question, unless the request has been superseded',
  confirms: false,
  input: Target.extend({
    requestOpId: z.string().describe('The operation that asked for the draft'),
    result: z.union([
      z.object({
        status: z.enum(['found', 'none']).describe('Whether the documents answered the question'),
        text: z.string().describe('The fitted model response'),
        quotation: z.string().optional().describe('Literal quotations from earlier responses'),
        sources: z.array(Source).describe('The documents the draft cites'),
        memory: memoryChangesInput.optional(),
        memoryNotes: z.array(z.string()).optional().describe('Notes from opening and updating deal memory'),
      }),
      z.object({
        status: z.literal('failed').describe('The draft could not be made'),
        error: z.string().optional().describe('Why it failed'),
      }),
    ]).describe('The model\'s reply'),
  }),
  targets: (_s, i) => [i.questionId],
  plan(state, input, ctx) {
    const q = liveQuestion(state, input);
    if (!q) return ok({ upserts: [], audit: [] });                       // question gone: nothing to apply
    if (!q.draft || q.draft.opId !== input.requestOpId) return ok({ upserts: [], audit: [] }); // superseded request
    // A late failure cannot downgrade a written reply. A failed request can still receive its reply.
    if (q.draft.status === 'found' || (q.draft.status === 'none' && input.result.status !== 'failed')) {
      return ok({ upserts: [], audit: [] });
    }
    const r = input.result;
    // a draft longer than one cell holds is a failed draft, to try again: it is never cut
    const text = r.status === 'failed' ? '' : composeDraftText(r);
    const tooLong = plainCited(text).length > TEXT_MAX;
    const { earlier, forWording, opId } = q.draft;
    const draft = r.status === 'failed' || tooLong
      ? { ...q.draft, status: 'failed' as const, error: r.status === 'failed' ? r.error : TOO_LONG }
      : { status: r.status, text, sources: r.sources, forWording, opId, ...(earlier ? { earlier } : {}) };
    return ok({
      dealId: q.dealId,
      upserts: [{ kind: 'question', record: { ...q, draft, updatedAt: ctx.at }, expectedRev: q.rev }],
      audit: [],
      ...(tooLong ? { effect: async (services: Services) => {
        logDraftFailure(services, q.id, TOO_LONG);
        return null;
      } } : {}),
    });
  },
});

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
