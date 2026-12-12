/**
 * "Add all unresolved to Q&A" (linking design, section 13): the questions a person kept from the preview, each linked to
 * its checklist item or finding, and the questions they chose to link instead, written as one change with one Undo.
 * Everything is read again here, just before writing: a point someone has asked about since, an item no longer a gap, a
 * question linked since, an item or finding no longer on the deal, or one point asked twice in the change
 * stops the whole change, and the refusal names it.
 */
import { z } from 'zod';
import { define, type Upsert, type AuditDraft, type Plan } from '../command';
import { Question, DealId, QuestionId, FindingId } from '../../domain/model';
import { numbering } from './questions';
import { ok, fail, notFound, rejected, type Failure } from '../../domain/result';
import {
  dealQuestions, findingItem, findingWorkstreamItemId, nextQuestionNumber, itemStanding, unresolvedTargets, type State,
} from '../state';
import { canLinkUnresolved, isApprovedLink } from '../unresolvedLinks';
import { openFindingsByItem } from '../itemStanding';

const Link = z.object({
  linkedItem: z.string().min(1).optional().describe('The id of the checklist item the question is for'),
  linkedFinding: FindingId.optional().describe('The finding the question is about'),
}).refine((x) => !!x.linkedItem || !!x.linkedFinding, 'A question here is for an item or a finding');
const onChecklist = (state: State, dealId: string, id: string) => (state.items[id] ? state.items[id].dealId === dealId : (Array.isArray(state.checklists[dealId]) && (state.checklists[dealId] as { id: string }[]).some((r) => r.id === id)));

export type QuestionUpsert = Upsert & { kind: 'question'; record: Question };

type ChosenLink = { questionId: string; linkedItem?: string; linkedFinding?: string; approval: string };
/** whether a refusal is the one for a chosen link that changed since: by its reason, not its words */
export const isLinkChanged = (error: Failure): boolean => error.kind === 'rejected' && error.reason === 'linkChanged';

/**
 * #1960: whether each new question still carries the workstream its point has now. The command runs after the write
 * queue drains, so a heading or finding changed since the preview must stop the whole change.
 */
function addedWorkstreamsStillMatch(
  state: State, dealId: string, adds: { workstream: string; linkedItem?: string; linkedFinding?: string }[],
): boolean {
  const current = new Map(unresolvedTargets(state, dealId).map((point) => [point.key, point.workstream]));
  return adds.every((add) => {
    const key = add.linkedFinding ? `f:${add.linkedFinding}` : `i:${add.linkedItem}`;
    return !current.has(key) || current.get(key) === add.workstream;
  });
}

const UNRESOLVED_LINK_CHANGED = 'A chosen link changed since, so nothing was added. Review the link again.';

function approvedLinksStillMatch(state: State, dealId: string, questions: Question[], links: ChosenLink[]) {
  if (!links.length) return true;
  const points = new Map(unresolvedTargets(state, dealId, questions).map((point) => [point.key, point]));
  return links.every((link) => {
    if (!!link.linkedItem === !!link.linkedFinding) return false;
    const point = points.get(link.linkedFinding ? 'f:' + link.linkedFinding : 'i:' + link.linkedItem);
    const q = state.questions[link.questionId];
    return !!point && q?.dealId === dealId && canLinkUnresolved(q, !!state.conflicts[q.id])
      && isApprovedLink({ point, q }, { questionId: link.questionId, fingerprint: link.approval });
  });
}

/**
 * The finding or item record behind each approved link, at the rev the check above just read (#88). The write refuses
 * if one changed since, such as a peer's edit syncing between this plan and the commit. An item that is only a check
 * row has no record yet (rev 0), so a peer's first edit of it is caught too.
 */
function pointRevisions(state: State, links: ChosenLink[]): NonNullable<Plan['expects']> {
  const revisions: NonNullable<Plan['expects']> = [];
  const expectItem = (id: string) => revisions.push({ kind: 'item', id, rev: state.items[id]?.rev ?? 0 });
  for (const { linkedFinding, linkedItem } of links) {
    if (!linkedFinding) {
      expectItem(linkedItem!);
      continue;
    }
    const finding = state.findings[linkedFinding];
    revisions.push({ kind: 'finding', id: linkedFinding, rev: finding?.rev ?? 0 });
    // #1960: A model-owned blank makes the approved finding link depend on its item's heading too.
    const headingItem = finding && findingWorkstreamItemId(state, finding);
    if (headingItem) expectItem(headingItem);
  }
  return revisions;
}

/** A new question, before the item or finding it is for. */
export const NewQuestion = z.object({
  text: z.string().min(1).describe('The new question as asked'),
  workstream: z.string().default('').describe('The workstream the question belongs to'),
});

/** A question in the log to link, before the item or finding it is linked to. */
export const ChosenQuestion = z.object({
  questionId: QuestionId,
  approval: z.string().min(1).describe('A fingerprint of the link the person was shown, refused if it has changed'),
});

/** What a change of no questions and no links is refused with, shared with the apply action (#1627). */
export const NOTHING_TO_ADD = 'Nothing to add';

const AddUnresolvedInput = z.object({
  dealId: DealId,
  add: z.array(NewQuestion.and(Link)).describe('The new questions to add, each for an item or a finding'),
  link: z.array(ChosenQuestion.and(Link)).describe('Questions to link to an item or a finding'),
}).refine((x) => x.add.length + x.link.length > 0, NOTHING_TO_ADD);

// #2278: Recheck gap eligibility against current findings before writing the batch.
function staleGap(state: State, { dealId, add, link }: z.output<typeof AddUnresolvedInput>) {
  const checked = state.checklists[dealId];
  const rows = new Map(Array.isArray(checked) ? checked.map((row) => [row.id, row]) : []);
  const flags = openFindingsByItem(state, dealId);
  return [...add, ...link].find(({ linkedItem, linkedFinding }) => {
    if (!linkedItem || linkedFinding) return false;
    const row = rows.get(linkedItem);
    return !row || itemStanding(state, dealId, row, flags).kind !== 'gap';
  });
}

type UnresolvedPlan = Plan & { upserts: QuestionUpsert[] };

export const AddUnresolved = define<z.output<typeof AddUnresolvedInput>, z.input<typeof AddUnresolvedInput>,
  UnresolvedPlan>({
  name: 'AddUnresolved',
  description: 'Add questions for unresolved checklist items and findings, and link logged ones to them, in one change',
  confirms: false,
  input: AddUnresolvedInput,
  targets: (_state, input) => [numbering(input.dealId), ...input.link.flatMap((link) => [
    link.questionId, ...(link.linkedFinding ? [link.linkedFinding] : []), ...(link.linkedItem ? [link.linkedItem] : []),
  ])],
  async prepare(store, input, { retained }) {
    if (retained && input.link.length) await store.refreshChecklist(input.dealId);
  },
  plan(state, input, ctx) {
    const d = state.deals[input.dealId]; if (!d) return fail(notFound('Deal not found', input.dealId));
    const qs = dealQuestions(state, d.id);
    const unchanged = approvedLinksStillMatch(state, d.id, qs, input.link)
      && addedWorkstreamsStillMatch(state, d.id, input.add);
    if (!unchanged) {
      return fail({ kind: 'rejected', message: UNRESOLVED_LINK_CHANGED, reason: 'linkChanged' });
    }
    const linking = new Set(input.link.map((l) => l.questionId));
    // asked about already, by a question that is not one this change links
    const asked = (l: { linkedItem?: string; linkedFinding?: string }) => qs.find((q) => !linking.has(q.id) && ((!!l.linkedItem && q.linkedItem?.id === l.linkedItem) || (!!l.linkedFinding && q.linkedFinding === l.linkedFinding)));
    const name = (l: { linkedItem?: string; linkedFinding?: string }) => (l.linkedFinding ? `“${state.findings[l.linkedFinding]?.title ?? 'a finding'}”` : `“${(Array.isArray(state.checklists[d.id]) ? (state.checklists[d.id] as { id: string; text: string }[]).find((r) => r.id === l.linkedItem)?.text : state.items[l.linkedItem!]?.text) ?? 'an item'}”`);
    for (const l of [...input.add, ...input.link]) {
      if (l.linkedFinding && (state.findings[l.linkedFinding]?.dealId !== d.id || state.findings[l.linkedFinding].status !== 'open')) return fail(rejected(`${name(l)} is no longer an open finding on this deal`));
      // #2280: The finding may name its item through a check row.
      if (l.linkedFinding && findingItem(state, state.findings[l.linkedFinding])?.off) {
        return fail(rejected('Its checklist item is turned off'));
      }
      if (l.linkedItem && !onChecklist(state, d.id, l.linkedItem)) return fail(notFound('An item is no longer on this deal’s checklist', l.linkedItem));
    }
    // one question per point: a new question and a link, or two of either, for the same item or finding would ask it twice
    const seen = new Set<string>();
    for (const l of [...input.add, ...input.link]) for (const k of [l.linkedItem && 'i:' + l.linkedItem, l.linkedFinding && 'f:' + l.linkedFinding]) {
      if (!k) continue; if (seen.has(k)) return fail(rejected(`${name(l)} is asked about twice in this change`)); seen.add(k);
    }
    if (new Set(input.link.map((l) => l.questionId)).size !== input.link.length) return fail(rejected('A question is linked twice in this change'));
    const stale = staleGap(state, input);
    if (stale) return fail(rejected(`${name(stale)} is no longer a gap`));
    for (const l of input.add) { const q = asked(l); if (q) return fail(rejected(`Q${q.n} was asked about ${name(l)} since`)); }
    const upserts: QuestionUpsert[] = [];
    const audit: AuditDraft[] = [];
    const created: string[] = [];
    const before: Question[] = [];
    let n = nextQuestionNumber(state, d.id);
    for (const a of input.add) {
      const id = ctx.ids.next('q'); created.push(id);
      upserts.push({ kind: 'question', expectedRev: null, record: Question.parse({
        id, dealId: d.id, rev: 0, createdAt: ctx.at, updatedAt: ctx.at, n: n++, text: a.text, workstream: a.workstream, askedBy: ctx.firm, priority: 'High',
        ...(a.linkedFinding ? { linkedFinding: a.linkedFinding } : {}), ...(a.linkedItem ? { linkedItem: { id: a.linkedItem } } : {}),
      }) });
      audit.push({ kind: 'created', recordId: id, dealId: d.id });
    }
    for (const l of input.link) {
      const q = state.questions[l.questionId];
      if (!q || q.dealId !== d.id) return fail(notFound('A question is no longer here', l.questionId));
      before.push(q);
      upserts.push({ kind: 'question', expectedRev: q.rev, record: { ...q, ...(l.linkedFinding ? { linkedFinding: l.linkedFinding } : {}), ...(l.linkedItem ? { linkedItem: { id: l.linkedItem } } : {}), updatedAt: ctx.at } });
      audit.push({ kind: 'edited', recordId: q.id, dealId: d.id, field: l.linkedItem ? 'linkedItem' : 'linkedFinding', to: l.linkedItem ?? l.linkedFinding });
    }
    const said = [input.add.length && `${input.add.length.toLocaleString('en-US')} question${input.add.length === 1 ? '' : 's'} added`, input.link.length && `${input.link.length.toLocaleString('en-US')} linked`].filter(Boolean).join(' · ');
    return ok({
      dealId: d.id, upserts, audit, expects: pointRevisions(state, input.link),
      index: created.length ? { dealId: d.id, add: created.map((id) => ({ kind: 'question' as const, id })) } : undefined,
      inverse: {
        command: 'RevertImport',
        input: { dealId: d.id, created, restore: before, findings: [], entries: [], said: 'Questions taken back' },
      },
      message: said,
    });
  },
});
