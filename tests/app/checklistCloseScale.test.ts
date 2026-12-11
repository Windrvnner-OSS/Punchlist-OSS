// @vitest-environment node
import { expect, it } from 'vitest';
import { AddDealItems } from '../../src/app/commands/checklist';
import { CreateDeal } from '../../src/app/commands/deals';
import { SetQuestionsStatus } from '../../src/app/commands/questions';
import { Undo } from '../../src/app/commands/undo';
import { settledQuestions } from '../../src/app/state';
import { itemId } from '../../src/domain/checklist';
import { Question } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import { pc } from './pcs';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';
import { recordContent } from '../fixtures/recordContent';

it('offers and closes exactly the linked settled questions in a portfolio log and restores them all', async () => {
  const office = pc('PC A', 'adoe');
  await office.store.boot();
  const created = resultValue(await office.store.dispatch(CreateDeal, { name: 'Portfolio', folders: [] }));
  await office.store.settled(created.opId);
  const dealId = created.created!.id;
  await office.store.loadDeal(dealId, { gaps: false });
  const texts = ['Executed direct agreement', 'Insurance is in place', 'Model is audited'];
  const items = texts.map((text) => ({ text, from: [{ layer: 'deal' as const, value: '' }] }));
  const added = resultValue(await office.store.dispatch(AddDealItems, { dealId, items }));
  await office.store.settled(added.opId);
  const [direct, insurance, model] = texts.map((text) => itemId(dealId, text));
  const links = [direct, insurance, model, undefined];
  const fixture = portfolioQuestions();
  const questions = fixture.map((text, index) => {
    const linked = links[index % links.length];
    return Question.parse({
      id: `q_01HPRBFXXXXXXXXXXXT${String(index).padStart(7, '0')}`,
      dealId, rev: 0, n: index + 1, text, askedBy: 'Lender diligence team',
      createdAt: '2026-11-14T09:00:00.000Z', updatedAt: '2026-11-14T09:00:00.000Z',
      linkedItem: linked ? { id: linked } : undefined,
    });
  });
  resultValue(await office.repo.transaction({
    writes: questions.map(({ id, ...fields }) => ({
      kind: 'question', id, data: { id, ...fields }, expectedRev: null,
    })),
    index: { dealId, add: questions.map(({ id }) => ({ kind: 'question', id })) },
  }));
  await office.store.retryDeal(dealId);
  const checklists = { [dealId]: [
    {
      id: direct, text: texts[0], result: 'satisfied' as const, docs: [],
      sources: [{ doc: 'Direct agreement.pdf', docId: 'd1', loc: 'p. 12' }],
    },
    { id: insurance, text: texts[1], result: 'gap' as const, docs: [] },
    { id: model, text: texts[2], result: 'unchecked' as const, docs: [] },
  ] };
  const before = structuredClone(Object.values(office.store.get().questions).sort((a, b) => a.n - b.n));
  expect(before.map(({ text }) => text)).toEqual(fixture);
  const offered = settledQuestions({ ...office.store.get(), checklists }, dealId);
  const closable = before.filter((_, index) => index % 4 === 0).map(({ id }) => id);
  expect(offered.close.map(({ q }) => q.id)).toEqual(closable);
  expect(offered.left).toEqual([]);
  const set = offered.close.map(({ q }) => ({ questionId: q.id, status: 'closed' as const }));
  const closing = resultValue(await office.store.dispatch(SetQuestionsStatus, { dealId, set }));
  await office.store.settled(closing.opId);
  const closed = Object.values(office.store.get().questions).sort((a, b) => a.n - b.n);
  expect(closed.filter(({ status }) => status === 'closed').map(({ id }) => id)).toEqual(closable);
  const undone = resultValue(await office.store.dispatch(Undo, { opId: closing.opId }));
  await office.store.settled(undone.opId);
  const restored = Object.values(office.store.get().questions).sort((a, b) => a.n - b.n);
  expect(restored.map(recordContent)).toEqual(before.map(recordContent));
});
