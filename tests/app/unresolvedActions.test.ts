// @vitest-environment node
// Previewing and applying "add all unresolved to Q&A" are actions: the preview phrases the points and writes no
// operation; the apply takes the preview's data back, asks the model nothing, and reports what it wrote (#1627).
import { chained } from '../../src/domain/errors';
import { describe, expect, it, vi } from 'vitest';
import { ApplyUnresolved, PreviewUnresolved, prepareHostedUnresolved } from '../../src/app/actions/unresolved';
import { changedSinceShown } from '../../src/app/addUnresolved';
import { NOTHING_TO_ADD } from '../../src/app/commands/addUnresolved';
import { CATALOG } from '../fixtures/catalogEntries';
import { CreateFinding, EditFinding } from '../../src/app/commands/findings';
import { CreateQuestion, DeleteQuestion, EditQuestionField } from '../../src/app/commands/questions';
import { Undo } from '../../src/app/commands/undo';
import { dealQuestions, nextQuestionNumber, unresolvedTargets } from '../../src/app/state';
import type { Store } from '../../src/app/store';
import { notFound, ok, rejected } from '../../src/domain/result';
import type { AiService } from '../../src/ports';
import { freshStore, operations, QUESTIONS, refusal } from './dealKit';
import { savedLargeDeal } from './savedDealFixture';
import { mixedUnresolved } from './unresolvedKit';

/** The open question the model says covers the Alpha finding, and that finding, as the link tests have them. */
const COVERING = 'Certificate renewal lender compliance';
const ALPHA = `${COVERING} Alpha`;
/** The point the stand-in model leaves without a question. */
const UNPHRASED = 'Finding 7';
const phrased = (what: string) => `Please provide the evidence for this point: ${what}`;

/** A large deal with 2,000 questions, 150 findings, the mock checklist’s gaps and a stand-in model. */
async function unresolvedDeal() {
  const made = await savedLargeDeal();
  const { dealId } = made;
  const phrase = vi.fn<NonNullable<AiService['phrase']>>(async ({ items }) => ok(items.map(({ what }) =>
    (what === UNPHRASED ? null : phrased(what)))));
  const asked = vi.fn<NonNullable<AiService['askedAlready']>>(async ({ point, questions }) =>
    ok(point === ALPHA ? questions.find(({ text }) => text === COVERING)?.id ?? null : null));
  made.store.services.ai.phrase = phrase;
  made.store.services.ai.askedAlready = asked;
  await made.store.dispatch(CreateFinding, { dealId, title: ALPHA, workstream: 'Legal' });
  await made.store.dispatch(CreateQuestion, { dealId, text: COVERING });
  return { ...made, dealId, phrase, asked };
}

/** The preview's data, as a caller holds it between the two actions. */
async function previewOf(store: Store, dealId: string) {
  const preview = await PreviewUnresolved.run(store, { dealId });
  if (!preview.ok) throw chained(preview.error.message, preview.error);
  return preview.value;
}

const questions = (store: Store, dealId: string) => dealQuestions(store.get(), dealId);

describe('the unresolved actions in the catalog', () => {
  it('are both in the catalog and only apply requires confirmation', () => {
    expect(CATALOG.find((entry) => entry.name === 'PreviewUnresolved')).toBe(PreviewUnresolved);
    expect(CATALOG.find((entry) => entry.name === 'ApplyUnresolved')).toBe(ApplyUnresolved);
    expect(PreviewUnresolved).toMatchObject({ kind: 'action', confirms: false });
    expect(ApplyUnresolved).toMatchObject({ kind: 'action', confirms: true });
  });
});

describe('the unresolved actions on a deal of 2,000 questions', () => {
  it('previews every phrased point, the offered link and the point left unphrased, and writes nothing', async () => {
    const { store, dealId, phrase } = await unresolvedDeal();
    const before = operations(store);
    const preview = await previewOf(store, dealId);
    // the deal's points as the preview read them, with the checklist it read
    const targets = unresolvedTargets(store.get(), dealId);
    expect(targets.length).toBeGreaterThan(120);
    const unphrased = targets.find((point) => point.what === UNPHRASED)!;
    expect(preview.out).toEqual([unphrased]);
    const draftable = targets.filter((point) => point !== unphrased && point.what !== ALPHA);
    expect(preview.points).toEqual(draftable.map((point) => ({
      key: point.key, text: phrased(point.what), workstream: point.workstream, kind: point.kind, need: point.need,
    })));
    const alpha = targets.find((point) => point.what === ALPHA)!;
    const covering = questions(store, dealId).find((q) => q.text === COVERING)!;
    expect(preview.links).toEqual([{ point: alpha.key, questionId: covering.id, fingerprint: expect.any(String) }]);
    expect(phrase.mock.calls.flatMap(([input]) => input.items)).toHaveLength(targets.length - 1);
    expect(operations(store)).toBe(before);
    expect(questions(store, dealId)).toHaveLength(QUESTIONS + 1);
  });

  it('refuses a confirmation approved after the signed-in person changed', async () => {
    const { store, dealId } = await unresolvedDeal();
    const preview = await previewOf(store, dealId);
    const prepared = await prepareHostedUnresolved(store, { dealId, ...preview });
    if (!prepared.ok) throw chained(prepared.error.message, prepared.error);
    const state = store.get();
    vi.spyOn(store, 'get').mockReturnValue({ ...state, user: { ...state.user!, name: 'Second analyst' } });
    expect(await prepared.value.run()).toMatchObject({ ok: false, error: { message: 'Sign-in changed' } });
  });

  it('applies the preview on another store, asking the model nothing; Undo takes it back', async () => {
    const { store, dealId, phrase, asked } = await unresolvedDeal();
    for (let index = 0; index < 75; index++) {
      const workstream = ['Finance', 'Tax', 'Operations'][index % 3];
      expect(refusal(await store.dispatch(CreateFinding, { dealId, title: `Open point ${index}`, workstream })))
        .toBeNull();
    }
    const preview = await previewOf(store, dealId);
    const beforeCalls = [phrase.mock.calls.length, asked.mock.calls.length];
    const fresh = await freshStore(store, dealId);
    expect(ApplyUnresolved.input.safeParse({ dealId, ...preview }).success).toBe(true);
    const firstNumber = nextQuestionNumber(store.get(), dealId);
    const targets = new Map(unresolvedTargets(store.get(), dealId).map((point) => [point.key, point]));
    const applied = await ApplyUnresolved.run(fresh, { dealId, ...preview });
    if (!applied.ok) throw chained(applied.error.message, applied.error);
    // the linked point is linked, not asked again: every other phrased point is a new question
    expect(applied.value).toMatchObject({ added: preview.points.length, linked: 1 });
    expect([phrase.mock.calls.length, asked.mock.calls.length]).toEqual(beforeCalls);
    const after = questions(fresh, dealId);
    expect(after).toHaveLength(QUESTIONS + 1 + preview.points.length);
    const covering = after.find((q) => q.text === COVERING)!;
    expect(covering.linkedFinding).toBe(preview.links[0].point.slice('f:'.length));
    expect(preview.points.length).toBeGreaterThan(200);
    expect(new Set(preview.points.map((point) => point.workstream)).size).toBeGreaterThan(3);
    const byNumber = new Map(after.map((question) => [question.n, question]));
    const created = preview.points.map((point, index) => {
      const number = firstNumber + index;
      const question = byNumber.get(number);
      if (!question) throw new Error(`Missing created question ${number}`);
      expect(question).toMatchObject({ text: point.text, workstream: point.workstream });
      const source = targets.get(point.key);
      if (!source) throw new Error(`Missing unresolved target ${point.key}`);
      const link = source.kind === 'gap' ? { linkedItem: source.itemId } : { linkedFinding: source.findingId };
      if (source.kind === 'gap') expect(question.linkedItem?.id).toBe(source.itemId);
      else expect(question.linkedFinding).toBe(source.findingId);
      return { result: 'created', point: point.key, questionId: question.id, number, workstream: point.workstream,
        ...link };
    });
    expect(applied.value).toMatchObject({
      workstreams: preview.points.map((point) => point.workstream),
      results: [...created, {
        result: 'linked', point: preview.links[0].point, questionId: preview.links[0].questionId,
        number: covering.n, workstream: covering.workstream, linkedFinding: covering.linkedFinding,
      }],
    });
    expect(after.some((q) => q.text === phrased(UNPHRASED))).toBe(false);
    expect(refusal(await fresh.dispatch(Undo, { opId: applied.value.opId }))).toBeNull();
    expect(questions(fresh, dealId)).toHaveLength(QUESTIONS + 1);
    expect(fresh.get().questions[covering.id].linkedFinding).toBeUndefined();
  });

  it('leaves out a dropped point, and leaves the linked point unresolved when its link is dropped', async () => {
    const { store, dealId } = await unresolvedDeal();
    const preview = await previewOf(store, dealId);
    const [dropped, ...points] = preview.points;
    const applied = await ApplyUnresolved.run(store, { dealId, points, links: [] });
    expect(applied.ok && applied.value).toMatchObject({ added: points.length, linked: 0 });
    const keys = new Set(unresolvedTargets(store.get(), dealId).map((point) => point.key));
    expect([...keys].sort()).toEqual([dropped.key, preview.out[0].key, preview.links[0].point].sort());
  });

  it('refuses, writing nothing, what changed since the preview, and a repeat of an apply', async () => {
    const { store, dealId } = await unresolvedDeal();
    const preview = await previewOf(store, dealId);
    const linked = preview.links[0];
    await store.dispatch(EditQuestionField, {
      dealId, questionId: linked.questionId, field: 'text', value: 'Has the certificate been renewed?',
    });
    const before = operations(store);
    const moved = await ApplyUnresolved.run(store, { dealId, ...preview });
    expect(refusal(moved)).toEqual(changedSinceShown(1));
    // the window's own sentence, word for word
    expect(refusal(moved)?.message).toBe('1 question changed since, so nothing was added');
    expect(changedSinceShown(2).message).toBe('2 questions changed since, so nothing was added');
    expect(operations(store)).toBe(before);
    const applied = await ApplyUnresolved.run(store, { dealId, points: preview.points, links: [] });
    expect(applied.ok && applied.value).toMatchObject({ added: preview.points.length });
    const written = operations(store);
    const again = await ApplyUnresolved.run(store, { dealId, points: preview.points, links: [] });
    expect(refusal(again)).toEqual(changedSinceShown(preview.points.length));
    expect(operations(store)).toBe(written);
  });

  it('refuses a link whose point was reworded since, though its question is still open', async () => {
    const { store, dealId } = await unresolvedDeal();
    const preview = await previewOf(store, dealId);
    const linked = preview.links[0];
    const findingId = linked.point.slice('f:'.length);
    const title = `${ALPHA} and its renewal`;
    await store.dispatch(EditFinding, { dealId, findingId, title, workstream: 'Legal', body: [] });
    const before = operations(store);
    const moved = await ApplyUnresolved.run(store, { dealId, points: [], links: [linked] });
    expect(refusal(moved)).toEqual(changedSinceShown(1));
    expect(operations(store)).toBe(before);
    expect(store.get().questions[linked.questionId].linkedFinding).toBeUndefined();
  });

  it('refuses a point someone asked about since the preview', async () => {
    const { store, dealId } = await unresolvedDeal();
    const preview = await previewOf(store, dealId);
    const point = preview.points.find((entry) => entry.kind === 'finding')!;
    const findingId = point.key.slice('f:'.length);
    await store.dispatch(CreateQuestion, { dealId, text: 'Asked by hand', linkedFinding: findingId });
    const before = operations(store);
    const applied = await ApplyUnresolved.run(store, { dealId, ...preview });
    expect(unresolvedTargets(store.get(), dealId).map((target) => target.key)).not.toContain(point.key);
    expect(refusal(applied)).toEqual(changedSinceShown(1));
    expect(operations(store)).toBe(before);
  });

  it('refuses a link sent with a fingerprint the preview did not give, though nothing changed', async () => {
    const { store, dealId } = await unresolvedDeal();
    const preview = await previewOf(store, dealId);
    const made = { ...preview.links[0], fingerprint: JSON.stringify(['a fingerprint of nothing previewed']) };
    const before = operations(store);
    const applied = await ApplyUnresolved.run(store, { dealId, points: [], links: [made] });
    expect(refusal(applied)).toEqual(changedSinceShown(1));
    expect(operations(store)).toBe(before);
    expect(store.get().questions[made.questionId].linkedFinding).toBeUndefined();
  });

  it('previews on a store that has not loaded the deal as on one that has', async () => {
    const { store, dealId } = await unresolvedDeal();
    const fresh = await freshStore(store, dealId);
    const preview = await PreviewUnresolved.run(fresh, { dealId });
    expect(preview).toEqual(ok(await previewOf(store, dealId)));
  });

  it('refuses a linked question deleted since, and a point the preview never returned', async () => {
    const { store, dealId } = await unresolvedDeal();
    const preview = await previewOf(store, dealId);
    const linked = preview.links[0];
    await store.dispatch(DeleteQuestion, { dealId, questionId: linked.questionId });
    const before = operations(store);
    const gone = await ApplyUnresolved.run(store, { dealId, points: [], links: [linked] });
    expect(refusal(gone)).toEqual(changedSinceShown(1));
    const never = { key: 'i:none', text: 'Is the item there?' };
    const unknown = await ApplyUnresolved.run(store, { dealId, points: [never], links: [] });
    expect(refusal(unknown)).toEqual(changedSinceShown(1));
    expect(operations(store)).toBe(before);
  });

  it('refuses no points and no links as the other applies refuse nothing, writing nothing', async () => {
    const { store, dealId } = await unresolvedDeal();
    const before = operations(store);
    const applied = await ApplyUnresolved.run(store, { dealId, points: [], links: [] });
    expect(refusal(applied)).toEqual(rejected(NOTHING_TO_ADD));
    expect(operations(store)).toBe(before);
  });

  it('refuses an unknown deal', async () => {
    const { store } = await unresolvedDeal();
    const unknown = { dealId: 'deal_unknown' };
    const kind = notFound('Deal not found', 'deal_unknown').kind;
    expect(refusal(await PreviewUnresolved.run(store, unknown))).toMatchObject({ kind });
    expect(refusal(await ApplyUnresolved.run(store, { ...unknown, points: [], links: [] }))).toMatchObject({ kind });
  });
});

it('reports an existing question linked to a checklist item in a mixed apply', async () => {
  const { store, dealId, data, expectedResults } = await mixedUnresolved();
  const applied = await ApplyUnresolved.run(store, { dealId, ...data });
  if (!applied.ok) throw new Error(applied.error.message);
  expect(applied.value).toMatchObject({ added: 1, linked: 2 });
  const expected = expectedResults();
  expect(applied.value.results).toEqual(expected);
  const itemLink = expected[1];
  expect(store.get().questions[itemLink.questionId].linkedItem?.id).toBe(itemLink.linkedItem);
});

describe('applying with no offered links', () => {
  it('needs no links list when the preview offered none', () => {
    const parsed = ApplyUnresolved.input.safeParse({ dealId: 'd1', points: [] });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.links).toEqual([]);
  });
});
