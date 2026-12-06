// The shared helpers of the read actions: a deal by id, its records loaded, a page of rows (#1616).
import { describe, expect, it } from 'vitest';
import { DealBrief } from '../../src/app/actions/dealBrief';
import { RequestQuestionDraft } from '../../src/app/actions/requestQuestionDraft';
import { GetDeal } from '../../src/app/actions/readDeals';
import { ListQuestions } from '../../src/app/actions/readQuestions';
import { paged, readDeal, resolveDeal } from '../../src/app/actions/reads';
import { CreateDeal } from '../../src/app/commands/deals';
import { resolveDealReference } from '../../src/app/dealReference';
import { failDealLoads, make, refusal, twoDealsOfOneName } from './dealKit';

async function twoProsewares() {
  const made = make();
  const { dealIds, name } = await twoDealsOfOneName(made);
  return { made, ids: dealIds, name };
}

describe('resolveDeal', () => {
  it('refuses all names directly while the boundary resolves them', async () => {
    const made = make();
    await made.store.boot();
    await made.store.dispatch(CreateDeal, { name: 'Atlas', folders: [] });
    const [id] = Object.keys(made.store.get().deals);
    for (const name of ['Atlas', 'project Atlas', 'Project Atlas']) {
      expect(resolveDealReference(made.store.get(), name)).toEqual({ ok: true, value: id });
      expect(refusal(resolveDeal(made.store, name))?.kind).toBe('notFound');
    }
    expect(refusal(resolveDealReference(made.store.get(), 'Project  Atlas'))?.kind).toBe('notFound');
  });

  it('takes the id of either deal', async () => {
    const { made, ids } = await twoProsewares();
    for (const id of ids) {
      const found = resolveDeal(made.store, id);
      expect(found.ok && found.value.id).toBe(id);
    }
  });

  it('takes only an own record as an id, not a name every object has', async () => {
    const { made } = await twoProsewares();
    for (const inherited of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      expect(refusal(resolveDeal(made.store, inherited))?.kind).toBe('notFound');
      const input = { deal: inherited };
      expect(refusal(await GetDeal.run(made.store, input))?.kind).toBe('notFound');
      expect(refusal(await ListQuestions.run(made.store, input))?.kind).toBe('notFound');
      expect(refusal(await DealBrief.run(made.store, { dealId: inherited }))?.kind).toBe('notFound');
    }
  });

  it('treats a question id that every object has like any unknown id', async () => {
    const { made, ids } = await twoProsewares();
    const draftFor = async (questionId: string) =>
      refusal(await RequestQuestionDraft.run(made.store, { dealId: ids[0], questionId }));
    const unknown = await draftFor('nope');
    for (const questionId of ['toString', '__proto__']) expect(await draftFor(questionId)).toEqual({
      ...unknown, message: expect.any(String),
    });
  });

  it('says an unknown id is not found', async () => {
    const { made } = await twoProsewares();
    expect(refusal(resolveDeal(made.store, 'Nothing'))?.kind).toBe('notFound');
  });
});

describe('readDeal', () => {
  it('refuses as the Store does when the deal\'s records cannot be listed', async () => {
    const made = make();
    await made.store.boot();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    const [{ id }] = Object.values(made.store.get().deals);
    failDealLoads(made);
    const result = await readDeal(made.store, id);
    expect(refusal(result)).toEqual({
      kind: 'unreachable',
      message: 'The deal could not be loaded. Retry when it is available.',
    });
  });

  it('hands back a deal whose records load', async () => {
    const made = make();
    await made.store.boot();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    const [{ id, name }] = Object.values(made.store.get().deals);
    const result = await readDeal(made.store, id);
    expect(result.ok && result.value.name).toBe(name);
  });
});

describe('paged', () => {
  const rows = Array.from({ length: 2000 }, (_, index) => `row ${index}`);

  it('cuts 2,000 rows into pages of 25', () => {
    const last = paged(rows, 80);
    expect(last.items).toHaveLength(25);
    expect(last.pages).toBe(80);
    expect(paged(rows, 81).items).toHaveLength(0);
  });

  it('starts at the first page', () => {
    expect(paged(rows, undefined).items[0]).toBe('row 0');
  });
});
