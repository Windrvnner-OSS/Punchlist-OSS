/**
 * Preview and apply "add all unresolved to Q&A" (#1627): the preview phrases each unresolved point and offers the open
 * questions that cover one, writing nothing; the apply takes that data back, asks the model nothing, and adds the
 * questions and links in one guarded write, which refuses whatever moved since the preview.
 */
import { z } from 'zod';
import { defineAction } from '../action';
import {
  changedSinceShown, prepareUnresolved, retryUnresolved, selectUnresolved, submitUnresolved, type SentLink,
  type UnresolvedPreview,
} from '../addUnresolved';
import { ChosenQuestion, NewQuestion, NOTHING_TO_ADD } from '../commands/addUnresolved';
import { unresolvedTargets, type Unresolved } from '../state';
import type { Store } from '../store';
import { linkApproval } from '../unresolvedLinks';
import { reportUnresolvedProgress } from '../unresolvedProgress';

import { samePerson } from '../../domain/names';
import { fail, ok, rejected } from '../../domain/result';
import { loadedDeal } from './loadedDeal';

const { questionId, approval } = ChosenQuestion.shape;
const { text } = NewQuestion.shape;

const pointKey = z.string().min(1).describe('The key of the unresolved point, as the preview returned it');

const dealId = z.string().min(1).describe('The id of a deal');

const LinkInput = z.object({ point: pointKey, questionId, fingerprint: approval });
const ApplyInput = z.object({
  dealId,
  points: z.array(z.object({
    key: pointKey,
    text,
    workstream: z.string().optional().describe('The workstream the preview showed; refused if it changed since'),
    need: z.string().optional().describe('The need the preview showed for a gap; refused if it changed since'),
  }))
    .describe('The phrased points to add as questions, as the preview returned them; leave one out to skip it'),
  links: z.array(LinkInput)
    .describe('The offered links to make instead of a new question, as the preview returned them; none when omitted')
    .default([]),
  out: z.array(z.looseObject({ key: pointKey })).optional()
    .describe('The points left for Retry, displayed at confirmation and not applied'),
});

/** The preview as plain data: each point's key and wording, each offered link by ids, and the points left unphrased. */
function plainPreview(preview: UnresolvedPreview) {
  return {
    points: preview.points.map(({ key, text, workstream, kind, need }) => ({ key, text, workstream, kind, need })),
    links: preview.links.map((link) => ({ point: link.point.key, ...linkApproval(link) })),
    out: preview.out,
  };
}

/**
 * A point sent back that is no longer unresolved: only its key is left, which `submitUnresolved` refuses as changed.
 * Its item id is the key itself, which names no item, so even a write that got past that check would be refused.
 */
const gonePoint = (key: string): Unresolved => ({ key, kind: 'gap', itemId: key, what: '', need: '', workstream: '' });

/**
 * The sent points and links, rebuilt from the deal's points as they are now. Each link keeps its question by id and
 * the approval it was sent with, so `submitUnresolved` checks that approval; a sent link's point is not asked again.
 */
function sentSelection(store: Store, input: z.infer<typeof ApplyInput>) {
  const targets = new Map(unresolvedTargets(store.get(), input.dealId).map((point) => [point.key, point]));
  const pointOf = (key: string) => targets.get(key) ?? gonePoint(key);
  const links = input.links.map((link): SentLink => ({
    point: pointOf(link.point),
    q: { id: link.questionId },
    approval: { questionId: link.questionId, fingerprint: link.fingerprint },
  }));
  // #1960: a workstream the preview showed is kept, so a change since is refused rather than silently replaced
  // #89: a need the preview showed is kept the same way, so a gap that asks for something else is not logged
  const points = input.points.map(({ key, text, workstream, need }) => ({
    ...pointOf(key), text, ...(workstream === undefined ? {} : { workstream }), ...(need === undefined ? {} : { need }),
  }));
  const linked = new Set(input.links.map((link) => link.point));
  const sent: UnresolvedPreview = { points, links: [], out: [] };
  return { points: selectUnresolved(sent, linked, new Map()).points, links };
}

/**
 * What the apply wrote, or the refusal: one of the command's own, or, when points or links moved since the
 * preview, how many did. The command adds every point and links every link, or refuses all.
 */
function appliedOutcome(
  submitted: Awaited<ReturnType<typeof submitUnresolved>>,
  sent: ReturnType<typeof sentSelection>,
) {
  if (submitted.kind === 'failed') return fail(submitted.error);
  if (submitted.kind === 'changed') return fail(changedSinceShown(submitted.count));
  return ok({
    opId: submitted.opId, added: sent.points.length, linked: sent.links.length,
    workstreams: sent.points.map((point) => point.workstream),
    results: submitted.results,
  });
}

const RetryInput = z.object({
  dealId,
  points: z.array(z.object({ key: pointKey, text }))
    .describe('The phrased points the preview returned, so the result lists them in order with the retried ones'),
  keys: z.array(pointKey).min(1).describe('The keys of the points the preview could not search or phrase (its `out`)'),
  links: z.array(LinkInput).optional().describe('The links already offered in the preview, with their approvals'),
});

/**
 * The points to retry as the deal has them now, or how many are gone (#1739, "retry unresolved"). A phrased point
 * that is no longer unresolved only drops out of the ordering; it does not stop the retry of the others.
 */
function currentPoints(store: Store, input: z.infer<typeof RetryInput>) {
  const targets = new Map(unresolvedTargets(store.get(), input.dealId).map((point) => [point.key, point]));
  const gone = input.keys.filter((key) => !targets.has(key));
  if (gone.length) return fail(changedSinceShown(gone.length));
  const sent = input.points
    .filter(({ key }) => targets.has(key))
    .map(({ key, text }) => ({ ...targets.get(key)!, text }));
  return ok({ sent, out: input.keys.map((key) => targets.get(key)!) });
}

export const RetryUnresolved = defineAction({
  name: 'RetryUnresolved',
  description: 'Search and phrase only the failed points, preserving the earlier offers and their approvals',
  confirms: false,
  stoppable: true,
  input: RetryInput,
  async run(store, input) {
    const loaded = await loadedDeal(store, input.dealId);
    if (!loaded.ok) return loaded;
    // the points are checked against the checklist's gaps, so it is read first, as the apply does
    await store.refreshChecklist(input.dealId);
    const current = currentPoints(store, input);
    if (!current.ok) return current;
    const links = input.links ?? [];
    const taken = new Set(links.map((link) => link.questionId));
    const retried = await reportUnresolvedProgress(store, input.dealId,
      (progress) => retryUnresolved(store, input.dealId, current.value.out, taken, progress));
    if (!retried.ok) return retried;
    const preview = retried.value({ points: current.value.sent, links: [], out: current.value.out });
    const offered = plainPreview(preview!).links;
    return ok({ points: preview!.points, links: [...links, ...offered], out: preview!.out });
  },
});

export const PreviewUnresolved = defineAction({
  name: 'PreviewUnresolved',
  description: 'Phrase a question for each unresolved gap and finding, and offer logged questions that cover one',
  confirms: false,
  stoppable: true,
  input: z.object({ dealId }),
  async run(store, input) {
    const loaded = await loadedDeal(store, input.dealId);
    if (!loaded.ok) return loaded;
    const prepared = await reportUnresolvedProgress(store, input.dealId,
      (progress) => prepareUnresolved(store, input.dealId, progress));
    if (!prepared.ok) return prepared;
    return ok(plainPreview(prepared.value));
  },
});

/** Applied again, the points it added are no longer unresolved, so the repeat is refused as changed since. */
export const ApplyUnresolved = defineAction({
  name: 'ApplyUnresolved',
  description: 'Add the previewed questions and make the previewed links; refused if the points changed since',
  confirms: true,
  input: ApplyInput,
  async run(store, input) {
    const loaded = await loadedDeal(store, input.dealId);
    if (!loaded.ok) return loaded;
    if (!input.points.length && !input.links.length) return fail(rejected(NOTHING_TO_ADD));
    // the sent points are rebuilt from the checklist's gaps before the submit reads it again, so it is read first here
    await store.refreshChecklist(input.dealId);
    const selected = sentSelection(store, input);
    return appliedOutcome(await submitUnresolved(store, input.dealId, selected), selected);
  },
});

/** One hosted confirmation for the entire submitted preview, with the same apply-time guards on approval (#1961). */
export async function prepareHostedUnresolved(store: Store, input: z.output<typeof ApplyInput>) {
  const loaded = await loadedDeal(store, input.dealId);
  if (!loaded.ok) return loaded;
  if (!input.points.length && !input.links.length) return fail(rejected(NOTHING_TO_ADD));
  const affected = input.links.map(({ questionId }) => {
    const record = store.get().questions[questionId];
    const q = record?.dealId === input.dealId ? record : undefined;
    return { kind: 'question' as const, id: questionId, label: q?.text ?? questionId, rev: q?.rev ?? null };
  });
  // the approval belongs to the person who was signed in when it was issued, as for any guarded confirmation
  const actor = store.get().user?.name;
  return ok({
    confirms: true,
    affected,
    impact: { points: input.points, links: input.links, out: input.out ?? [] },
    async run() {
      if (!samePerson(store.get().user?.name, actor)) return fail({ kind: 'conflict', message: 'Sign-in changed' });
      const outcome = await ApplyUnresolved.runParsed(store, input, 'hosted');
      return outcome.ok ? ok({ kind: 'action' as const, data: outcome.value }) : outcome;
    },
  });
}
