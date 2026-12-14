// @vitest-environment node
import { expect, it } from 'vitest';
import { Mem } from './reviewKit';
import {
  deal, findingsWith, fittingFindingBody, lockupChecklist, longFindingDetail, setup, storedFindings, val, type Call,
} from './aiKit';

it.each([
  ['overlong detail', [longFindingDetail]],
  ['an unshown document ID', ['The draft doc_123456789012345678901234 requires a review. [^1]']],
])('a reply cut off after a whole finding with %s does not store that finding', async (_name, invalid) => {
  let attempts = 0;
  let rejected = '';
  const cutOff = (call: Call) => {
    const { items } = findingsWith(call, invalid);
    // The last complete entry is discarded. Keep the invalid finding ahead of it.
    const whole = JSON.stringify({ items: [...items, { id: 'filler', result: 'more', need: 'n' }] });
    rejected = `${whole.slice(0, -2)},{"id": "x`;
    return rejected;
  };
  const s = setup(
    (call) => (++attempts === 1 ? cutOff(call) : findingsWith(call, fittingFindingBody)),
    undefined,
    { checklist: () => lockupChecklist, local: new Mem() },
  );
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  expect(await s.ai.callLog()).toContainEqual(expect.objectContaining({
    replies: [rejected],
    errors: expect.arrayContaining([expect.stringContaining('The reply could not be used')]),
  }));
  const stored = await storedFindings(s.repo);
  expect(stored).toHaveLength(1);
  expect(stored[0].body).toEqual([['The draft sets it at 1.25x.', { cite: 1, before: ' ' }]]);
});
