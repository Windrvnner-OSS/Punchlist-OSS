// ListQuestions and GetQuestion: a deal's questions, read by number or id on a 2,000 question deal (#1616).
import { describe, expect, it } from 'vitest';
import { GetQuestion, ListQuestions } from '../../src/app/actions/readQuestions';
import { CATALOG } from '../../src/app/catalog';
import { dealQuestions } from '../../src/app/state';
import { ids, largeDeal, make, QUESTIONS, refusal } from './dealKit';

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
    const first = dealQuestions(made.store.get(), dealId)[6];
    const twin = { ...first, id: ids.next('q'), text: 'A twin' };
    const write = { kind: 'question' as const, id: twin.id, data: twin, expectedRev: null };
    const index = { dealId, add: [{ kind: 'question' as const, id: twin.id }] };
    const written = await made.repo.transaction({ writes: [write], index });
    expect(written.ok).toBe(true);
    const again = make({ repo: made.repo });
    await again.store.boot();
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
    const last = await list(80);
    const past = await list(81);
    expect(last.ok && last.value.items.map((question) => question.n)).toEqual(
      Array.from({ length: 25 }, (_, index) => QUESTIONS - 24 + index),
    );
    expect(past.ok && past.value.items).toHaveLength(0);
  });
});
