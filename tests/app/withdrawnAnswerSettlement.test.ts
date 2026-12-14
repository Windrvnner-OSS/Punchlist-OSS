// @vitest-environment node
// #2: a response that settled a checklist item and was then withdrawn or changed no longer settles it,
// settles no question through close settled, and a contradictory answer is judged again (linking design 10, 12, 13).
import { expect, test, vi } from 'vitest';
import { memoItems } from '../../src/app/memo';
import { AddDealItems } from '../../src/app/commands/checklist';
import { CreateQuestion, SetResponse } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { checklistRows } from '../../src/app/checklistView';
import { itemStanding, settledQuestions } from '../../src/app/state';
import { itemId } from '../../src/domain/checklist';
import { ok, resultValue } from '../../src/domain/result';
import { actionData } from './hostedChecklistFixture';
import { recoveryApp, recoveryDeal } from './recoveryKit';

const text = 'Insurance coverage';
const need = 'An executed policy';
const answer = 'The signed policy is attached. Coverage applies in full.';
const contradiction = 'No policy exists; the carrier refused to bind coverage.';

async function settledThenWithdrawn() {
  const app = recoveryApp();
  const { store } = app;
  const dealId = await recoveryDeal(app);
  const id = itemId(dealId, text);
  resultValue(await store.dispatch(AddDealItems, { dealId, items: [{ text, from: [{ layer: 'deal', value: '' }] }] }));
  store.services.ai.checklist = async () => ok([{ id, text, need, result: 'gap', docs: [] }]);
  await store.refreshChecklist(dealId);
  const question = resultValue(await store.dispatch(CreateQuestion, {
    dealId, text: 'Please confirm cover', linkedItem: id,
  })).created!;
  const judge = vi.fn(async ({ answer: given }: { answer: string }) => given === answer
    ? ok({ verdict: 'yes' as const, why: 'Policy covers the site' })
    : ok({ verdict: 'no' as const, why: 'Contradicts the need' }));
  store.services.ai.addresses = judge;
  const respond = async (response: string) => {
    resultValue(await store.dispatch(SetResponse, { dealId, questionId: question.id, response }));
    await store.quiesce();
  };
  const row = () => (store.get().checklists[dealId] as any[]).find((r) => r.id === id);
  const standing = () => itemStanding(store.get(), dealId, row());
  const catalog = createCatalogSession(store);
  const previewClose = async () => actionData<{ items: { questionId: string }[]; out: { items: any[] } }>(
    await catalog.dispatch({ name: 'PreviewCloseSettledQuestions', input: { dealId } }));
  const memoKinds = () => memoItems(store.get(), dealId)!.map((m) => m.kind);
  await respond(answer);
  expect(store.get().items[id].resolution?.status).toBe('resolved'); // precondition: the answer settled the item
  expect(standing().kind).toBe('person');
  await respond(''); // withdraw it
  expect(store.get().questions[question.id].response ?? '').toBe('');
  return { store, dealId, id, question, respond, judge, standing, row, catalog, previewClose, memoKinds };
}

test('after the settling response is withdrawn, the item no longer stands as settled', async () => {
  const w = await settledThenWithdrawn();
  // Would pass the bug if standing still reads 'person' with the response gone.
  expect(w.standing().kind).toBe('gap');
});

test('after withdrawal, the close-settled preview does not offer the question (linking design 13)', async () => {
  const w = await settledThenWithdrawn();
  const data = await w.previewClose();
  expect(data.items.map((i) => i.questionId)).not.toContain(w.question.id);
});

test('after withdrawal, approving close-settled cannot close the question (linking design 13)', async () => {
  const w = await settledThenWithdrawn();
  const outcome = await w.catalog.dispatch({
    name: 'CloseSettledQuestions', input: { dealId: w.dealId, questionIds: [w.question.id] },
  });
  const refused = !outcome.ok;
  if (!refused) {
    const reviewed = resultValue(outcome);
    if (reviewed.kind === 'confirmation') await w.catalog.confirm(reviewed.receipt, { kind: 'approve' });
  }
  await w.store.quiesce();
  expect(w.store.get().questions[w.question.id].status).toBe('open');
});

test('after withdrawal, the memo does not count the item as satisfied/resolved (linking design 12)', async () => {
  const w = await settledThenWithdrawn();
  expect(w.memoKinds()).toEqual(['gap']);
});

test('a contradictory replacement answer is judged and the item stops reading as settled', async () => {
  const w = await settledThenWithdrawn();
  expect(w.store.get().questions[w.question.id].status).toBe('open');
  const judgedBefore = w.judge.mock.calls.length;
  await w.respond(contradiction);
  // The judge must be consulted on the new, contradictory answer (the mark must not silence it).
  expect(w.judge.mock.calls.length).toBeGreaterThan(judgedBefore);
  expect(w.judge.mock.calls.at(-1)![0].answer).toBe(contradiction);
});

test('after a contradictory answer, standing, close-settled and memo agree the item is not settled', async () => {
  const w = await settledThenWithdrawn();
  await w.respond(contradiction);
  const stands = w.standing().kind;
  const offered = (await w.previewClose()).items.map((i) => i.questionId).includes(w.question.id);
  const rows = checklistRows(w.store.get(), w.dealId);
  expect({ stands, offered, memo: w.memoKinds(), counted: rows.active.length }).toEqual(
    { stands: 'gap', offered: false, memo: ['gap'], counted: 1 });
  expect(settledQuestions(w.store.get(), w.dealId).close).toHaveLength(0);
});

test('a changed response no longer settles the item, and restoring the same words settles it again', async () => {
  const w = await settledThenWithdrawn();
  await w.respond(answer);
  expect(w.standing().kind).toBe('person');
  await w.respond('Coverage is under review.');
  expect(w.standing().kind).toBe('gap');
  expect((await w.previewClose()).items.map((i) => i.questionId)).not.toContain(w.question.id);
  await w.respond(answer);
  expect(w.standing().kind).toBe('person');
});
