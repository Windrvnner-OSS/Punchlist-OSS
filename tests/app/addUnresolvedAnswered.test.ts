// @vitest-environment node
// A gap that repeats a question already in the Q&A log, answered or closed, links to it instead of adding another.
import { expect, it } from 'vitest';
import { prepareUnresolved, submitUnresolved, selectUnresolved } from '../../src/app/addUnresolved';
import { AddUnresolved } from '../../src/app/commands/addUnresolved';
import { CreateQuestion, SetQuestionStatus, SetResponse } from '../../src/app/commands/questions';
import { canLinkUnresolved, linkApproval } from '../../src/app/unresolvedLinks';
import { itemId } from '../../src/domain/checklist';
import { ok } from '../../src/domain/result';
import { val } from '../backend/reviewKit';
import { deal, make } from './importKit';

const GAPS = 100;
const QUESTIONS = 2000;
const gapText = (n: number) => `Provide schedule ${n} of the facility agreement`;
const askedAs = (n: number) => `Please send schedule ${n} of the facility agreement`;

/** A deal with 100 gap items and a 2,000-question log; the log's question n repeats gap n for the first 100. */
async function crowded() {
  const { store } = make();
  const dealId = await deal(store);
  const texts = Array.from({ length: GAPS }, (_, n) => gapText(n));
  store.services.ai.checklist = async () => ok(texts.map((text) => ({
    id: itemId(dealId, text), text, result: 'gap' as const, docs: [],
  })));
  store.services.ai.phrase = async ({ items }) => ok(items.map(({ what }) => `Please provide: ${what}`));
  // a stand-in for the model: it names the logged question that repeats the point, when there is one
  store.services.ai.askedAlready = async ({ point, questions }) => {
    const n = /schedule (\d+)/.exec(point)?.[1];
    return ok(questions.find(({ text }) => text === askedAs(Number(n)))?.id ?? null);
  };
  return { store, dealId };
}

async function fillLog(store: ReturnType<typeof make>['store'], dealId: string) {
  for (let n = 0; n < QUESTIONS; n++) {
    const text = n < GAPS ? askedAs(n) : `Unrelated diligence request ${n}`;
    val(await store.dispatch(CreateQuestion, { dealId, text }));
  }
  const byN = Object.values(store.get().questions).sort((a, b) => a.n - b.n);
  // the repeats of gaps 0-49 are answered, 50-69 are closed with a response, 70-99 stay open
  for (const q of byN.slice(0, 70)) {
    val(await store.dispatch(SetResponse, { dealId, questionId: q.id, response: `Sent as ${q.n}` }));
    const status = q.n <= 50 ? 'answered' : 'closed';
    val(await store.dispatch(SetQuestionStatus, { dealId, questionId: q.id, status }));
  }
  return byN;
}

it('links every gap to the logged question that repeats it, answered or not, at a 2,000-question log', async () => {
  const { store, dealId } = await crowded();
  await fillLog(store, dealId);
  const preview = val((await prepareUnresolved(store, dealId))!);
  expect(preview.links).toHaveLength(GAPS);
  expect(preview.points).toEqual([]);
  expect(preview.links.filter(({ q }) => q.status !== 'open')).toHaveLength(70);
  const before = Object.keys(store.get().questions).length;
  const approved = new Map(preview.links.map((link) => [link.point.key, linkApproval(link)]));
  const selected = selectUnresolved(preview, new Set(), approved);
  const result = await submitUnresolved(store, dealId, selected as never);
  expect(result.kind).toBe('added');
  expect(Object.keys(store.get().questions)).toHaveLength(before);
  expect(Object.values(store.get().questions).filter((q) => q.linkedItem)).toHaveLength(GAPS);
}, 120_000);

it('offers an unlinked question of any status, and never one linked elsewhere or in two versions', async () => {
  const { store, dealId } = await crowded();
  const byN = await fillLog(store, dealId);
  const state = store.get();
  const answered = state.questions[byN[0].id];
  expect(canLinkUnresolved(answered, false)).toBe(true);
  expect(canLinkUnresolved(answered, true)).toBe(false);
  expect(canLinkUnresolved({ ...answered, linkedItem: { id: 'x' } }, false)).toBe(false);
  expect(canLinkUnresolved({ ...answered, linkedFinding: 'f' as never }, false)).toBe(false);
}, 120_000);

it('refuses a link to a question linked meanwhile, even with a valid approval, and changes nothing', async () => {
  const { store, dealId } = await crowded();
  await fillLog(store, dealId);
  const preview = val((await prepareUnresolved(store, dealId))!);
  const [first, second] = preview.links.filter(({ q }) => q.status === 'answered');
  const chosen = (link: typeof first) => ({
    questionId: link.q.id, linkedItem: link.point.itemId, approval: linkApproval(link).fingerprint,
  });
  val(await store.dispatch(AddUnresolved, { dealId, add: [], link: [chosen(first)] }));
  // the first question is now linked: a link to it from the second gap, approved as it was shown, is refused
  const stale = { ...chosen(first), linkedItem: second.point.itemId };
  const refused = await store.dispatch(AddUnresolved, { dealId, add: [], link: [stale] });
  expect(!refused.ok && refused.error).toMatchObject({ kind: 'rejected', reason: 'linkChanged' });
  expect(store.get().questions[first.q.id].linkedItem?.id).toBe(first.point.itemId);
  expect(store.get().questions[second.q.id].linkedItem).toBeUndefined();
}, 120_000);
