// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { diligenceQuestions } from './dealList';
import type { Repository } from '../../src/ports';
import { carry, Mem, pc, val } from './logRepositoryKit';

const wording = diligenceQuestions().slice(0, 2_000);

async function writeDeal(repo: Repository, dealId: string) {
  val(await repo.transaction({
    writes: [{ kind: 'deal', id: dealId, data: { id: dealId, name: dealId }, expectedRev: null }],
    index: { dealId: '_', add: [{ kind: 'deal', id: dealId }] },
  }));
  for (let batch = 0; batch < 20; batch++) {
    const offset = batch * 100;
    const ids = Array.from({ length: 100 }, (_, index) => `q-${dealId}-${offset + index}`);
    val(await repo.transaction({
      writes: ids.map((id, index) => ({
        kind: 'question', id, data: { id, dealId, text: wording[offset + index] }, expectedRev: null,
      })),
      index: { dealId, add: ids.map((id) => ({ kind: 'question', id })) },
    }));
  }
}

describe('start-up at deal scale', { concurrent: false, shuffle: false }, () => {
  const office = pc('Office', 'adoe');
  const deals = Array.from({ length: 20 }, (_, index) => `d${String(index).padStart(2, '0')}`);

  // Set up the writing PC in groups. The reader still opens the same 40,000-question folder in one test.
  for (let first = 0; first < deals.length; first += 5) {
    it(`writes 2,000 questions for deals ${first + 1} through ${first + 5}`, async () => {
      for (const dealId of deals.slice(first, first + 5)) await writeDeal(office.repo, dealId);
    });
  }

  it('reads the 20 deals, prioritizes the opened deal and loads the remaining questions in the background',
    async () => {
    const shared = new Mem();
    carry(office.shared, shared);
    const parts = () => [...new Set(shared.reads.map((name) => /-(d\d+|_)-\d{4}\.jsonl$/.exec(name)?.[1]))]
      .sort();
    const { repo } = pc('Laptop', 'adoe', shared);
    expect(parts()).toEqual(['_']);
    expect(val(await repo.list('deal', '_'))).toHaveLength(20);

    const opened = val(await repo.list('question', 'd17'));
    expect(opened).toHaveLength(2000);
    const texts = opened.map(({ envelope }) => (envelope.data as { text: string }).text);
    expect(new Set(texts)).toEqual(new Set(wording));
    expect(parts()).toEqual(['_', 'd17']);

    await repo.ready();
    expect(parts()).toEqual(['_', ...deals].sort());
    for (const dealId of deals) expect(val(await repo.list('question', dealId))).toHaveLength(2000);
  });
});
