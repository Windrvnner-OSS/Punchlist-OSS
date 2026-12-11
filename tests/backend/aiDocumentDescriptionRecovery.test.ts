// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { processTimeout } from '../deadlines';
import { ask, bare, FA, searching, SIDE, val } from './aiKit';

vi.setConfig({ testTimeout: processTimeout });

it('reads a description loosely and retries it on the next read if the service is unreachable', async () => {
  const bareTwo = { d1: [bare(FA, 'lender'), bare(SIDE, 'step-in')] };
  const s = searching(() => ({ text: 'ok', sources: [] }), 'lender step-in', bareTwo, { describes: true,
    describe: () => ({
      summary: ' A senior credit agreement. ',
      keywords: ['lock-up', ' covenant ', '', ...Array.from({ length: 40 }, (_, index) => `k${index}`)],
      type: 'Credit agreement',
    }),
  });
  val(await s.ai.answer(ask('Lender step-in?')));
  await s.ai.described('d1');
  const fa = s.recs.d1.find((r) => r.name === FA.name)!;
  expect(fa.summary).toBe(' A senior credit agreement. ');
  expect(fa.keywords!.slice(0, 3)).toEqual(['lock-up', 'covenant', 'k0']);
  expect(fa.keywords).toHaveLength(42);
  expect(s.describeCalls[0].prompt).toContain('Include the other words people use for the same things');
  // An unreachable service leaves the description pending without using up an attempt.
  let down = true;
  const describe = () => {
    if (down) throw Object.assign(new Error('offline'), { code: 'unreachable' });
    return { summary: 'Back.', keywords: [] };
  };
  const u = searching(() => ({ text: 'ok', sources: [] }), 'lender', { d1: [bare(FA, 'lender')] }, {
    describes: true, describe,
  });
  val(await u.ai.answer(ask('Lender?')));
  await u.ai.described('d1');
  expect(u.recs.d1[0].summary).toBeUndefined();
  expect(u.recs.d1[0].undescribed).toBeUndefined();
  // The next read can retry a description interrupted by an unreachable service.
  const asked = u.describeCalls.length;
  expect(asked).toBeGreaterThan(0);
  down = false;
  val(await u.ai.answer(ask('Lender?')));
  await u.ai.described('d1');
  expect(u.recs.d1[0].summary).toBe('Back.');
  expect(u.describeCalls.length).toBe(asked + 1);
});
