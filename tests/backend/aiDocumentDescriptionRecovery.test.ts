// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { ask, bare, deal, FA, searching, SIDE, val } from './aiKit';

import { control } from '../../src/control';

it('reads a description loosely and retries after a watcher tick if the service is unreachable', async () => {
  const bareTwo = { d1: [bare(FA, 'lender'), bare(SIDE, 'step-in')] };
  const s = searching(() => ({ text: 'ok', sources: [] }), 'lender step-in', bareTwo, { describes: true,
    describe: () => ({
      summary: ' A senior credit agreement. ',
      keywords: ['lock-up', ' covenant ', '', ...Array.from({ length: 40 }, (_, index) => `k${index}`)],
      type: 'Credit agreement',
    }),
  });
  val(await s.ai.answer(ask('Lender step-in?'))); await s.ai.described('d1');
  const fa = s.recs.d1.find((r) => r.name === FA.name)!;
  expect(fa.summary).toBe(' A senior credit agreement. ');
  expect(fa.keywords!.slice(0, 3)).toEqual(['lock-up', 'covenant', 'k0']);
  expect(fa.keywords).toHaveLength(42);
  // #1587: synonyms and abbreviations come from the shared library, never from each document
  expect(s.describeCalls[0].prompt).not.toMatch(/words people use for the same things|defined abbreviations/);
  let down = true;
  const describe = () => {
    if (down) throw Object.assign(new Error('offline'), { code: 'unreachable' });
    return { summary: 'Back.', keywords: [] };
  };
  const u = searching(() => ({ text: 'ok', sources: [] }), 'lender', { d1: [bare(FA, 'lender')] }, {
    describes: true, describe,
  });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    await deal(u.repo);
    u.ai.watchDeals();
    await u.ai.settled();
    val(await u.ai.answer(ask('Lender?')));
    await u.ai.described('d1');
    expect(u.recs.d1[0].summary).toBeUndefined();
    expect(u.recs.d1[0].undescribed).toBeUndefined();
    const asked = u.describeCalls.length;
    expect(asked).toBeGreaterThan(0);
    down = false;
    val(await u.ai.answer(ask('Lender?')));
    await u.ai.described('d1');
    expect(u.describeCalls).toHaveLength(asked);
    await vi.advanceTimersByTimeAsync(control.timings.roundWatch);
    await u.ai.settled();
    expect(u.recs.d1[0].summary).toBe('Back.');
    expect(u.describeCalls).toHaveLength(asked + 1);
  } finally {
    await u.ai.close();
    vi.useRealTimers();
  }
});
