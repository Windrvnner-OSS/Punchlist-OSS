// The shared helpers of the read actions: a deal by id or name, its records loaded, a page of rows (#1616).
import { describe, expect, it } from 'vitest';
import { DealBrief } from '../../src/app/actions/dealBrief';
import { RequestQuestionDraft } from '../../src/app/actions/requestQuestionDraft';
import { GetDeal } from '../../src/app/actions/readDeals';
import { ListQuestions } from '../../src/app/actions/readQuestions';
import { paged, readDeal, resolveDeal } from '../../src/app/actions/reads';
import { CreateDeal } from '../../src/app/commands/deals';
import { SetDealMember } from '../../src/app/commands/members';
import { DEAL_LOAD_FAILED } from '../../src/app/dealLoadFailed';
import { failDealLoads, make, refusal, twoDealsOfOneName } from './dealKit';

async function twoProsewares() {
  const made = make();
  const { dealIds, name } = await twoDealsOfOneName(made);
  return { made, ids: dealIds, name };
}

describe('resolveDeal', () => {
  it('refuses a name two of the deals share and lists both', async () => {
    const { made, ids, name } = await twoProsewares();
    const error = refusal(resolveDeal(made.store, name));
    expect(error?.kind).toBe('rejected');
    for (const id of ids) expect(error?.message).toContain(id);
  });

  it('takes a name exactly: padding and case make it another name', async () => {
    const { made, name } = await twoProsewares();
    for (const other of [` ${name} `, name.toUpperCase()]) {
      expect(refusal(resolveDeal(made.store, other))?.kind).toBe('notFound');
    }
  });

  it('takes the id of either deal', async () => {
    const { made, ids } = await twoProsewares();
    for (const id of ids) {
      const found = resolveDeal(made.store, id);
      expect(found.ok && found.value.id).toBe(id);
    }
  });

  it('leaves a deal off the person\'s list out of the refusal', async () => {
    const { made, ids, name } = await twoProsewares();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    const all = Object.keys(made.store.get().deals);
    const other = all.find((id) => !ids.includes(id))!;
    await made.store.dispatch(SetDealMember, { dealId: other, on: false });
    const error = refusal(resolveDeal(made.store, name));
    expect(error?.message).not.toContain(other);
    for (const id of ids) expect(error?.message).toContain(id);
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

  it('says a name no deal has is not found', async () => {
    const { made } = await twoProsewares();
    expect(refusal(resolveDeal(made.store, 'Nothing'))?.kind).toBe('notFound');
  });
});

describe('readDeal', () => {
  it('refuses as the Store does when the deal\'s records cannot be listed', async () => {
    const made = make();
    await made.store.boot();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    const name = Object.values(made.store.get().deals)[0].name;
    failDealLoads(made);
    const result = await readDeal(made.store, name);
    expect(refusal(result)).toEqual({
      kind: 'unreachable',
      message: DEAL_LOAD_FAILED,
    });
  });

  it('hands back a deal whose records load', async () => {
    const made = make();
    await made.store.boot();
    await made.store.dispatch(CreateDeal, { name: 'Proseware', folders: [] });
    const name = Object.values(made.store.get().deals)[0].name;
    const result = await readDeal(made.store, name);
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
