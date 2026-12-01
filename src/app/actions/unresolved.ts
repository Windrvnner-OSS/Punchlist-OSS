/**
 * Preview and apply "add all unresolved to Q&A" (#1627): the preview phrases each unresolved point and offers the open
 * questions that cover one, writing nothing; the apply takes that data back, asks the model nothing, and adds the
 * questions and links through the window's own submit, which refuses whatever moved since the preview.
 */
import { z } from 'zod';
import { defineAction } from '../action';
import {
  prepareUnresolved, selectUnresolved, submitUnresolved, type SentLink, type UnresolvedPreview,
} from '../addUnresolved';
import { ChosenQuestion, NewQuestion } from '../commands/addUnresolved';
import { unresolvedTargets, type Unresolved } from '../state';
import type { Store } from '../store';
import { linkApproval } from '../unresolvedLinks';
import { DealId } from '../../domain/model';
import { fail, ok, type Result } from '../../domain/result';
import { loadedDeal } from './loadedDeal';

const { questionId, approval } = ChosenQuestion.shape;
const { text } = NewQuestion.shape;

const pointKey = z.string().min(1).describe('The key of the unresolved point, as the preview returned it');

const ApplyInput = z.object({
  dealId: DealId,
  points: z.array(z.object({ key: pointKey, text }))
    .describe('The phrased points to add as questions, as the preview returned them; leave one out to skip it'),
  links: z.array(z.object({ point: pointKey, questionId, fingerprint: approval }))
    .describe('The offered links to make instead of a new question, as the preview returned them'),
});

/** The preview as plain data: each point's key and wording, each offered link by ids, and the points left unphrased. */
function plainPreview(preview: UnresolvedPreview) {
  return {
    points: preview.points.map(({ key, text, workstream, kind }) => ({ key, text, workstream, kind })),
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
  const points = input.points.map((point) => ({ ...pointOf(point.key), text: point.text }));
  const linked = new Set(input.links.map((link) => link.point));
  const sent: UnresolvedPreview = { points, links: [], out: [] };
  return { points: selectUnresolved(sent, linked, new Map()).points, links };
}

/**
 * What the apply did, as plain data: what it wrote, or the window's refusal when points moved since the preview (the
 * points still unresolved as previewed, and the links no longer approved, by key).
 */
type Applied =
  | { kind: 'added'; opId: string; added: number; linked: number }
  | { kind: 'changed'; count: number; keys: string[]; invalidLinks: string[] };

/** The outcome as data; the command adds every point and links every link it is given, or refuses them all. */
function appliedOutcome(
  submitted: Awaited<ReturnType<typeof submitUnresolved>>, sent: { points: unknown[]; links: unknown[] },
): Result<Applied> {
  if (submitted.kind === 'failed') return fail({ kind: 'failed', message: submitted.message });
  if (submitted.kind === 'changed') {
    const { count, keys, invalidLinks } = submitted;
    return ok({ kind: 'changed', count, keys: [...keys], invalidLinks: [...invalidLinks] });
  }
  return ok({ kind: 'added', opId: submitted.opId, added: sent.points.length, linked: sent.links.length });
}

export const PreviewUnresolved = defineAction({
  name: 'PreviewUnresolved',
  description: 'Phrase a question for each unresolved gap and finding, and offer open questions that cover one',
  confirms: false,
  input: z.object({ dealId: DealId }),
  async run(store, input) {
    const loaded = await loadedDeal(store, input.dealId);
    if (!loaded.ok) return loaded;
    // without a progress signal the preparation is never abandoned, so it always gives a result
    const prepared = (await prepareUnresolved(store, input.dealId))!;
    if (!prepared.ok) return prepared;
    return ok(plainPreview(prepared.value));
  },
});

export const ApplyUnresolved = defineAction({
  name: 'ApplyUnresolved',
  description: 'Add the previewed questions and make the previewed links; refused if the points changed since',
  confirms: false,
  input: ApplyInput,
  async run(store, input) {
    const loaded = await loadedDeal(store, input.dealId);
    if (!loaded.ok) return loaded;
    await store.refreshChecklist(input.dealId);
    const selected = sentSelection(store, input);
    return appliedOutcome(await submitUnresolved(store, input.dealId, selected), selected);
  },
});
