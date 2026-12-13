import { citedParagraphsFromModel } from '../../domain/cite';
import { settled } from '../settled';
import { z } from 'zod';
import { control } from '../../control';
import { define, type Plan, type PlanCtx } from '../command';
import { Finding, FindingId, DealId, Source, Tombstone, docKey, type AuditKind } from '../../domain/model';
import { setFindingStatus, reviewFinding, checkFinding, markFindingByResponse } from '../../domain/transitions';
import { plainCited } from '../../domain/citedValue';
import type { State } from '../state';
import { ok, fail, notFound, rejected, invalid, failureText, type Result } from '../../domain/result';
import { keepAside, otherCopies, type ShownNote } from './keptVersions';
import { inSources } from '../citations';
import { cutByStop } from '../../backend/stopped';
import { checkEditSources, FindingBodyInput, mergeFindingWords, sameEditValue } from './findingEditWords';
import {
  ReassessmentStart, reassessmentAudit, reassessmentChanges, reassessmentWorkChanged, startOf,
} from './findingReassessment';

export { FindingBodyInput, typedParagraphs } from './findingEditWords';

const Target = z.object({ dealId: DealId, findingId: FindingId });
const live = (state: any, i: { dealId: string; findingId: string }): Finding | null => { const f = state.findings[i.findingId]; return f && f.dealId === i.dealId ? f : null; };

/** the longest title a person can give a finding */
export const TITLE_MAX = control.limits.titleMax;
const trimmedFindingTitle = z.string().trim();

export const CreateFinding = define({
  name: 'CreateFinding',
  description: 'Add a finding to a deal, from a chat answer or typed by a person',
  confirms: false,
  input: z.object({
    dealId: DealId,
    title: trimmedFindingTitle.min(1, 'Give the finding a title')
      .max(TITLE_MAX, `Keep the title under ${TITLE_MAX} characters`)
      .describe('The finding\'s title'),
    workstream: z.string().min(1, 'Choose a workstream').describe('The workstream the finding belongs to'),
    body: z.array(z.string()).default([]).describe('The paragraphs of the finding\'s detail'),
    sources: z.array(Source).default([]).describe('The documents the finding cites'),
    origin: z.enum(['chat', 'human']).default('human').describe('Whether it comes from a chat answer or a person'),
  }),
  targets: () => [],
  plan(state, input, ctx) {
    const d = state.deals[input.dealId];
    if (!d) return fail(notFound('Deal not found', input.dealId));
    const id = ctx.ids.next('f');
    const body = input.origin === 'chat'
      ? citedParagraphsFromModel(input.body, input.sources.length) : input.body;
    const f = Finding.parse({
      id, dealId: d.id, rev: 0, createdAt: ctx.at, updatedAt: ctx.at, title: input.title, workstream: input.workstream,
      raisedAt: ctx.at, body, sources: input.sources, origin: input.origin, raisedBy: ctx.actor,
    });
    const chk = checkFinding(f); if (!chk.ok) return chk;
    return ok({
      created: { id },
      dealId: d.id,
      upserts: [{ kind: 'finding', record: f, expectedRev: null }],
      index: { dealId: d.id, add: [{ kind: 'finding', id }] },
      audit: [{ kind: 'created', recordId: id, dealId: d.id, text: f.title }],
      inverse: { command: 'DeleteFinding', input: { dealId: d.id, findingId: id } },
      message: 'Finding created',
    });
  },
});

export const FindingEditSnapshot = z.object({
  title: z.string().describe('The title when the edit began'),
  workstream: z.string().describe('The workstream when the edit began'),
  body: FindingBodyInput.describe('The detail when the edit began'),
  sources: z.array(Source).optional().describe('The sources observed with that detail'),
});

/**
 * A person corrects a finding's own words: title, workstream, detail. Its status, its review
 * mark and its sources are not touched. Only explicit pieces attach citations to typed detail.
 */
export const EditFinding = define({
  name: 'EditFinding',
  description: 'Change a finding\'s title, workstream or detail',
  confirms: false,
  input: Target.extend({
    title: z.string().describe('The finding\'s title'),
    /** blank where the model left it blank (an issues-list point): the rest stays editable (#1062) */
    workstream: z.string().describe('The workstream the finding belongs to; may be blank'),
    body: FindingBodyInput.describe('The paragraphs of the finding\'s detail'),
    /** the finding as the edit began: only fields the person changed from it are written, so a change made elsewhere
     *  meanwhile stays */
    base: FindingEditSnapshot.optional()
      .describe('A JSON snapshot of the title, workstream, detail, and optionally its observed sources'),
  }),
  targets: (_s, i) => [i.findingId],
  plan(state, input, ctx) {
    const f = live(state, input);
    if (!f) return fail(notFound('Finding not found', input.findingId));
    const words = mergeFindingWords(input, f);
    if (!words.ok) return words;
    const { title, workstream, body } = words.value;
    const detailChanged = !sameEditValue(body, f.body);
    const bound = checkEditSources(body, detailChanged, input.base, f);
    if (!bound.ok) return bound;
    // A title that is already over the limit can still be edited, but cannot grow.
    if (title.length > TITLE_MAX && title.length > f.title.length) {
      const message = `Keep the title under ${TITLE_MAX} characters`;
      return fail(invalid(message, { title: message }));
    }
    const changed = [
      title !== f.title && 'title',
      workstream !== f.workstream && 'workstream',
      detailChanged && 'detail',
    ].filter(Boolean) as string[];
    if (!changed.length) return ok({ upserts: [], audit: [] });
    const record: Finding = {
      ...f, title, workstream, body, updatedAt: ctx.at,
      ...(changed.includes('detail') ? { ownWords: true } : {}),
      ...(changed.includes('title') ? { aiTitle: undefined } : {}),
      ...(changed.includes('workstream') ? { aiWorkstream: undefined } : {}),
    };
    return ok({
      dealId: f.dealId,
      upserts: [{ kind: 'finding', record, expectedRev: f.rev }],
      audit: [{ kind: 'edited', recordId: f.id, dealId: f.dealId, text: `Edited ${changed.join(', ')}`,
        ...(detailChanged ? { field: 'body', from: f.body, to: body } : {}),
      }],
      inverse: { command: 'RestoreFindingSnapshot', input: { dealId: f.dealId, findingId: f.id, snapshot: f } },
      message: 'Finding edited',
    });
  },
});

function findingTransitionPlan(
  finding: Finding, transition: ReturnType<typeof setFindingStatus>, message: string,
): Result<Plan> {
  if (!transition.ok) return transition;
  const { record, audit } = transition.value;
  if (!audit.length) return ok({ upserts: [], audit: [] });
  const { id, dealId, rev } = finding;
  return ok({
    dealId,
    upserts: [{ kind: 'finding', record, expectedRev: rev }],
    audit: audit.map((entry) => ({ ...entry, kind: entry.kind as AuditKind, recordId: id, dealId })),
    inverse: { command: 'RestoreFindingSnapshot', input: { dealId, findingId: id, snapshot: finding } },
    message,
  });
}

export const SetFindingStatus = define({
  name: 'SetFindingStatus',
  description: 'Close a finding or reopen it, with an optional note',
  confirms: false,
  input: Target.extend({
    status: z.enum(['open', 'closed']).describe('The status to set: open or closed'),
    note: z.string().optional().describe('A note to keep with the change'),
  }),
  targets: (_s, i) => [i.findingId],
  plan(state, input, ctx) {
    const finding = live(state, input);
    if (!finding) return fail(notFound('Finding not found', input.findingId));
    const transition = setFindingStatus(finding, input.status, input.note, { at: ctx.at, actor: ctx.actor });
    const message = finding.status !== input.status
      ? `Finding ${input.status === 'closed' ? 'closed' : 'reopened'}` : 'Note added';
    return findingTransitionPlan(finding, transition, message);
  },
});

export const ReviewFinding = define({
  name: 'ReviewFinding',
  description: 'Mark a finding as reviewed by the person, or take the mark back',
  confirms: false,
  input: Target.extend({ reviewed: z.boolean().describe('True to mark it reviewed, false to take the mark back') }),
  targets: (_s, i) => [i.findingId],
  plan(state, input, ctx) {
    const finding = live(state, input);
    if (!finding) return fail(notFound('Finding not found', input.findingId));
    const transition = reviewFinding(finding, input.reviewed, { at: ctx.at, actor: ctx.actor });
    const message = input.reviewed ? 'Finding marked reviewed' : 'Review cleared';
    return findingTransitionPlan(finding, transition, message);
  },
});

export const DeleteFinding = define({
  name: 'DeleteFinding',
  description: 'Delete a finding; it can be restored from Deleted',
  // The host asks for approval before deleting a finding.
  confirms: true,
  input: Target,
  targets: (_s, i) => [i.findingId],
  plan(state, input, ctx) {
    const f = live(state, input);
    if (!f) return fail(notFound('Finding not found', input.findingId));
    const tomb = Tombstone.parse({ kind: 'finding', dealId: f.dealId, id: f.id, title: f.title, at: ctx.at, actor: ctx.actor, snapshot: f });
    return ok({
      dealId: f.dealId,
      upserts: [{ kind: 'tombstone', record: tomb, expectedRev: null }],
      removes: [{ kind: 'finding', id: f.id, rev: f.rev }],
      index: { dealId: f.dealId, remove: [{ kind: 'finding', id: f.id }], add: [{ kind: 'tombstone', id: f.id }] },
      audit: [{ kind: 'deleted', recordId: f.id, dealId: f.dealId, text: f.title }],
      inverse: { command: 'RestoreFinding', input: { dealId: f.dealId, findingId: f.id } },
      message: 'Finding deleted',
    });
  },
});

/**
 * #90: A response saved on a linked question while the finding was deleted marks it as it would have marked a live
 * one, so a restored finding is reassessed against what arrived in the meantime.
 */
function markedByResponsesWhileDeleted(
  state: State, restored: Finding, deleted: { at: string }, ctx: PlanCtx,
): Finding {
  let finding = restored;
  for (const q of Object.values(state.questions)) {
    const arrived = q.linkedFinding === finding.id && q.dealId === finding.dealId
      && plainCited(q.response).trim() && q.updatedAt >= deleted.at;
    if (!arrived || finding.updatedOn?.questions?.includes(q.id)) continue;
    if (finding.updated && !finding.updatedOn) continue; // marked for another reason: stands until reassessed
    finding = markFindingByResponse(finding, q, ctx).record;
  }
  return finding;
}

export const RestoreFinding = define({
  name: 'RestoreFinding',
  description: 'Put a deleted finding back',
  confirms: false,
  // `copy`: as on RestoreQuestion
  input: Target.extend({
    copy: z.string().optional().describe('Which copy to bring back when two PCs deleted different words'),
  }),
  targets: (_s, i) => [i.findingId],
  plan(state, input, ctx) {
    const t = state.tombstones[input.findingId] as ShownNote | undefined;
    if (!t || t.kind !== 'finding' || t.dealId !== input.dealId) return fail(notFound('Nothing to restore', input.findingId));
    const snap = input.copy ? t.copies?.find((c) => c.ver === input.copy)?.snapshot : t.snapshot;
    if (!snap) return fail(notFound('That copy is no longer here', input.findingId));
    const snapshot = Finding.parse({ ...(snap as object), id: t.id, updatedAt: ctx.at });
    const f = markedByResponsesWhileDeleted(state, snapshot, t, ctx);
    const others = keepAside('finding', f.dealId, f.id, otherCopies(t, f), [f], state.tombstones);
    return ok({
      dealId: f.dealId,
      upserts: [{ kind: 'finding', record: f, expectedRev: null }, ...others.upserts],
      removes: [{ kind: 'tombstone', id: f.id, rev: null }],
      index: { dealId: f.dealId, add: [{ kind: 'finding', id: f.id }, ...others.ids.map((id) => ({ kind: 'tombstone' as const, id }))], remove: [{ kind: 'tombstone', id: f.id }] },
      audit: [{ kind: 'restored', recordId: f.id, dealId: f.dealId }],
      inverse: { command: 'DeleteFinding', input: { dealId: input.dealId, findingId: input.findingId } },
      message: 'Finding restored',
    });
  },
});

export const RestoreFindingSnapshot = define({
  name: 'RestoreFindingSnapshot',
  description: 'Put a finding back as it was, which is how Undo takes back a change to it',
  confirms: false,
  input: Target.extend({ snapshot: Finding.describe('The finding as it was') }),
  targets: (_s, i) => [i.findingId],
  plan(state, input, ctx) {
    const f = live(state, input);
    if (!f) return fail(notFound('Finding not found', input.findingId));
    if (input.snapshot.id !== f.id || input.snapshot.dealId !== f.dealId) return fail(rejected('Snapshot does not match this finding'));
    return ok({
      dealId: f.dealId,
      upserts: [{ kind: 'finding', record: { ...input.snapshot, rev: f.rev, updatedAt: ctx.at }, expectedRev: f.rev }],
      audit: [{ kind: 'edited', recordId: f.id, dealId: f.dealId, text: 'Restored' }],
      inverse: { command: 'RestoreFindingSnapshot', input: { dealId: f.dealId, findingId: f.id, snapshot: f } },
    });
  },
});

/** Reassess: the model re-reads the finding against the documents and responses now in the deal. Two phases like drafts. */
export const Reassess = define({
  name: 'Reassess',
  description: 'Ask the model to re-read a finding against the deal\'s documents and responses',
  confirms: false,
  input: Target,
  targets: (_s, i) => [i.findingId],
  plan(state, input, ctx) {
    const f = live(state, input);
    if (!f) return fail(notFound('Finding not found', input.findingId));
    const { dealId, findingId } = input; const requestOpId = ctx.opId;
    const from = startOf(state, f);
    return ok({
      dealId: f.dealId, upserts: [], audit: [],
      effect: async (services) => {
        const r = await settled(() => services.ai.reassess({ dealId, findingId }));
        // #2009: a reassessment the host's stop ended writes nothing: the finding stays as it was
        if (cutByStop(r)) return null;
        const result = r.ok ? r.value : { error: `Finding not updated. ${failureText(r.error)}` };
        return { command: 'ApplyReassessment', input: { dealId, findingId, requestOpId, from, result } };
      },
    });
  },
});

/**
 * The reply lands. It replaces the finding's words and the sources they cite, and nothing a person did while it ran:
 * words or a review changed meanwhile, or a finding closed meanwhile, and nothing is replaced. Added sources stay,
 * and the "May be out of date" mark stays when anything arrived that the update did not read, so the next update reads it.
 */
export const ApplyReassessment = define({
  name: 'ApplyReassessment',
  description: 'Write the model\'s re-reading into an open finding, with Undo; refused if changed or closed meanwhile',
  confirms: false,
  input: Target.extend({
    requestOpId: z.string().describe('The operation that asked for the update'),
    from: ReassessmentStart.optional().describe('What the update started from, to tell what changed while it ran'),
    result: z.union([
      z.object({
        body: z.array(z.string()).describe('The new paragraphs of the finding\'s detail'),
        sources: z.array(Source).describe('The documents the new detail cites'),
        notice: z.string().optional().describe('The explicit documents that left the deal'),
      }),
      z.object({ error: z.string().describe('Why the update failed') }),
    ]).describe('The model\'s reply: new detail and sources, or an error'),
  }),
  targets: (_s, i) => [i.findingId],
  plan(state, input, ctx) {
    const f = live(state, input);
    // #556: a finding deleted while the update ran is said, not skipped without a word
    if (!f) return fail({ kind: 'failed', message: 'Not updated: the finding was deleted meanwhile' });
    if ('error' in input.result) return fail({ kind: 'failed', message: input.result.error });
    // Only an open finding is updated from the documents.
    // One a person closed while the update ran stays as they closed it
    // Its mark stays so it offers Reopen, and Undo on "Finding closed" still works.
    // Both refusals are said as 'failed': this runs as the update's follow-up,
    // which says only a failure, and the person
    // requested an update and waited, so the update ending with no word would read as one that did nothing.
    if (f.status !== 'open') return fail({ kind: 'failed', message: 'Not updated: the finding was closed meanwhile' });
    if (reassessmentWorkChanged(f, input.from)) {
      return fail({ kind: 'failed', message: 'Not updated: the finding was changed meanwhile' });
    }
    const { body, sources, reworded, cleared, mark } = reassessmentChanges(state, f, input.result, input.from);
    const next: Finding = {
      ...f, body, sources, ownWords: reworded ? undefined : f.ownWords, ...mark,
      updatedAt: ctx.at, ...(cleared ? { reviewed: null } : {}),
    };
    return ok({
      dealId: f.dealId,
      upserts: [{ kind: 'finding', record: next, expectedRev: f.rev }],
      audit: reassessmentAudit(f, next, cleared),
      inverse: { command: 'RestoreFindingSnapshot', input: { dealId: f.dealId, findingId: f.id, snapshot: f } },
      message: [cleared ? 'Finding updated · review cleared' : 'Finding updated', input.result.notice]
        .filter(Boolean).join(' · '),
    });
  },
});

/**
 * The "May be out of date" mark after a document is attached. A mark set for another reason (a check, a cited document
 * gone from the data room) is left as it is, as a response leaves one (transitions.ts): the next update must still read
 * it, and an update running now must not take the document's mark for the only news (#327). A mark from responses, an
 * earlier attach's, or none gives way to the document's: responses and added sources are compared on their own when an
 * update lands.
 */
function attachMark(finding: Finding, doc: string): Pick<Finding, 'updated' | 'updatedWhy' | 'updatedOn'> {
  const ownReason = finding.updated && !finding.updatedOn && !attachedReason(finding);
  if (ownReason) return { updated: true, updatedWhy: finding.updatedWhy, updatedOn: undefined };
  return { updated: true, updatedWhy: `${doc} attached`, updatedOn: undefined };
}

/** whether the finding's mark is the one attaching one of its sources set */
const attachedReason = (finding: Finding) =>
  finding.sources.some((source) => finding.updatedWhy === `${source.doc} attached`);

/** A document a person attached to a finding: it joins the finding's sources and offers a reassessment. */
export const AttachDocumentToFinding = define({
  name: 'AttachDocumentToFinding',
  description: 'Attach a document to a finding as one of its sources',
  confirms: false,
  input: Target.extend({
    doc: z.string().min(1).describe('The name of the document'),
    docId: z.string().min(1).describe('The id of the document'),
  }),
  targets: (_s, i) => [i.findingId],
  plan(state, input, ctx) {
    const f = live(state, input);
    if (!f) return fail(notFound('Finding not found', input.findingId));
    if (inSources(f, docKey(input))) return ok({ upserts: [], audit: [] });
    const sources = [...f.sources, { doc: input.doc, loc: '', docId: input.docId }];
    const next: Finding = { ...f, sources, ...attachMark(f, input.doc), updatedAt: ctx.at };
    return ok({
      dealId: f.dealId,
      upserts: [{ kind: 'finding', record: next, expectedRev: f.rev }],
      audit: [{ kind: 'document', recordId: f.id, dealId: f.dealId, text: `${input.doc} attached`, ref: { doc: input.doc } }],
      inverse: { command: 'RestoreFindingSnapshot', input: { dealId: f.dealId, findingId: f.id, snapshot: f } },
      message: `${input.doc} added to the finding’s sources`,
    });
  },
});
