/**
 * Preview and apply "add all unresolved to Q&A" (#1627): the preview phrases each unresolved point and offers the open
 * questions that cover one, writing nothing; the apply takes that data back, asks the model nothing, and adds the
 * questions and links through the window's own submit, which refuses whatever moved since the preview.
 */
import { z } from 'zod';
import { defineAction } from '../action';
import { prepareUnresolved, selectUnresolved, submitUnresolved, type UnresolvedPreview } from '../addUnresolved';
import { ChosenQuestion, NewQuestion } from '../commands/addUnresolved';
import { unresolvedTargets, type Unresolved } from '../state';
import type { Store } from '../store';
import { linkApproval } from '../unresolvedLinks';
import { DealId, type Question } from '../../domain/model';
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

/** A question sent back that is no longer on the deal: only its id, which `submitUnresolved` refuses as changed. */
const goneQuestion = (id: string) => ({ id, text: '' }) as Question;

/** The sent points and links, rebuilt from the deal's points as they are now; each link keeps its sent approval. */
function sentPreview(store: Store, input: z.infer<typeof ApplyInput>): UnresolvedPreview {
  const state = store.get();
  const targets = new Map(unresolvedTargets(state, input.dealId).map((point) => [point.key, point]));
  const pointOf = (key: string) => targets.get(key) ?? gonePoint(key);
  return {
    points: input.points.map((point) => ({ ...pointOf(point.key), text: point.text })),
    links: input.links.map((link) => ({
      point: pointOf(link.point),
      q: state.questions[link.questionId] ?? goneQuestion(link.questionId),
      approval: { questionId: link.questionId, fingerprint: link.fingerprint },
    })),
    out: [],
  };
}

/** What the change wrote, from the operation it recorded: the questions its Undo removes, and those it unlinks. */
function writtenCounts(store: Store, opId: string) {
  const inverse = store.get().ops[opId]?.inverse?.input as { created: string[]; restore: Question[] };
  return { added: inverse.created.length, linked: inverse.restore.length };
}

/**
 * What the apply did, as plain data: what it wrote, or the window's refusal when points moved since the preview (the
 * points still unresolved as previewed, and the links no longer approved, by key).
 */
type Applied =
  | { kind: 'added'; opId: string; added: number; linked: number }
  | { kind: 'changed'; count: number; keys: string[]; invalidLinks: string[] };

function appliedOutcome(store: Store, submitted: Awaited<ReturnType<typeof submitUnresolved>>): Result<Applied> {
  if (submitted.kind === 'failed') return fail({ kind: 'failed', message: submitted.message });
  if (submitted.kind === 'changed') {
    const { count, keys, invalidLinks } = submitted;
    return ok({ kind: 'changed', count, keys: [...keys], invalidLinks: [...invalidLinks] });
  }
  return ok({ kind: 'added', opId: submitted.opId, ...writtenCounts(store, submitted.opId) });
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
    const preview = sentPreview(store, input);
    // every link sent is one the caller kept, so each is approved as it was sent; its point is then not asked again
    const approved = new Map(preview.links.map((link) => [link.point.key, linkApproval(link)]));
    const { points, links } = selectUnresolved(preview, new Set(), approved);
    return appliedOutcome(store, await submitUnresolved(store, input.dealId, { points, links }));
  },
});
