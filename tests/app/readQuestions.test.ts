// ListQuestions and GetQuestion: a deal's questions, read by number or id on a 2,000 question deal (#1616).
import { describe, expect, it } from 'vitest';
import { GetQuestion, ListQuestions } from '../../src/app/actions/readQuestions';
import { paged } from '../../src/app/actions/reads';
import { SetResponse } from '../../src/app/commands/questions';
import { CATALOG } from '../fixtures/catalogEntries';
import { dealQuestions } from '../../src/app/state';
import { largeDeal, make, QUESTIONS, refusal, withTwinQuestion } from './dealKit';

async function large() {
  const made = make();
  const dealId = await largeDeal(made);
  return { made, dealId };
}

const get = (made: ReturnType<typeof make>, dealId: string, question: string) =>
  GetQuestion.run(made.store, GetQuestion.input.parse({ deal: dealId, question }));

describe('the question read actions', () => {
  it('are in the catalog and refuse empty inputs in their schemas', () => {
    const names = CATALOG.map((entry) => entry.name);
    expect(names).toContain('ListQuestions');
    expect(names).toContain('GetQuestion');
    expect(GetQuestion.input.safeParse({ deal: 'd', question: '' }).success).toBe(false);
    expect(GetQuestion.input.safeParse({ deal: '', question: '1' }).success).toBe(false);
    expect(ListQuestions.input.safeParse({ deal: 'd', page: 0 }).success).toBe(false);
  });
});

describe('GetQuestion', () => {
  it('reads a question by its number across 2,000', async () => {
    const { made, dealId } = await large();
    for (const n of [1, 1000, QUESTIONS]) {
      const result = await get(made, dealId, String(n));
      expect(result.ok && result.value.n).toBe(n);
    }
  });

  it('does not find a number past the last or a number written with a Q', async () => {
    const { made, dealId } = await large();
    expect(refusal(await get(made, dealId, String(QUESTIONS + 1)))?.kind).toBe('notFound');
    expect(refusal(await get(made, dealId, 'Q7'))?.kind).toBe('notFound');
  });

  it('does not take digits that are not a plain number as a number', async () => {
    const { made, dealId } = await large();
    for (const text of ['007', '0', '7 ']) {
      expect(refusal(await get(made, dealId, text))?.kind).toBe('notFound');
    }
  });

  it('reads a question by its id', async () => {
    const { made, dealId } = await large();
    const target = dealQuestions(made.store.get(), dealId)[41];
    const result = await get(made, dealId, target.id);
    expect(result.ok && result.value.id).toBe(target.id);
  });

  it('refuses two questions of one number and lists both', async () => {
    const { made, dealId } = await large();
    const { again, first, twin } = await withTwinQuestion(made, dealId, 6);
    const error = refusal(await get(again, dealId, '7'));
    expect(error?.kind).toBe('rejected');
    expect(error?.message).toContain(first.id);
    expect(error?.message).toContain(twin.id);
  });
});

describe('ListQuestions', () => {
  it('pages 2,000 questions as 80 pages of 25 and then none', async () => {
    const { made, dealId } = await large();
    const list = (page: number) => ListQuestions.run(made.store, ListQuestions.input.parse({ deal: dealId, page }));
    const state = made.store.get();
    const questions = state.questions;
    let scans = 0;
    state.questions = new Proxy(questions, {
      ownKeys(target) {
        scans++;
        return Reflect.ownKeys(target);
      },
    });
    const first = await list(1);
    expect(scans).toBe(1);
    expect(first.ok && first.value.items.map((question) => question.n))
      .toEqual(Array.from({ length: 25 }, (_, index) => index + 1));
    made.store.ui({ toasts: [] }); // UI publication does not change the Q&A projection.
    const last = await list(80);
    const past = await list(81);
    expect(scans).toBe(1);
    expect(last.ok && last.value.items.map((question) => question.n)).toEqual(
      Array.from({ length: 25 }, (_, index) => QUESTIONS - 24 + index),
    );
    expect(past.ok && past.value.items).toHaveLength(0);
    if (!first.ok) throw new Error(first.error.message);
    const changed = await made.store.dispatch(SetResponse, {
      dealId, questionId: first.value.items[0].id, response: 'Still awaiting the signature.',
    });
    expect(changed.ok).toBe(true);
    const updated = await list(1);
    expect(updated.ok && updated.value.items[0].response).toBe('Still awaiting the signature.');
  });
});

it('reads only the requested indices of a deal-sized projection', async () => {
  const { made, dealId } = await large();
  const rows = dealQuestions(made.store.get(), dealId);
  expect(rows).toHaveLength(2000);
  const indices: number[] = [];
  const observed = new Proxy(rows, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) indices.push(Number(key));
      return Reflect.get(target, key, receiver);
    },
  });
  const middle = paged(observed, 41, 25);
  expect(middle).toMatchObject({ page: 41, pages: 80, total: 2000 });
  expect(middle.items.map(({ id }) => id)).toEqual(rows.slice(1000, 1025).map(({ id }) => id));
  expect(indices).toHaveLength(25);
  expect(indices).toEqual(Array.from({ length: 25 }, (_, index) => index + 1000));
  indices.length = 0;
  expect(paged(observed, 81, 25)).toEqual({ items: [], page: 81, pages: 80, total: 2000 });
  expect(indices).toEqual([]);
});
