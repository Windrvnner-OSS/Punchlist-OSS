// @vitest-environment node
import { expect, expectTypeOf, it } from 'vitest';
import type { ChecklistReadPolicy, ChosenRecords } from '../../src/backend/checklistReadPolicy';
import type { makeSettleOwn } from '../../src/backend/checklistSettlement';
import { acceptCompleteOwn, type OwnCompleteness, type Seen } from '../../src/backend/ownReads';

it('keeps wide completeness separate from the read policy', () => {
  type ReadWide = Parameters<typeof makeSettleOwn>[0]['readWide'];
  type SettleOwn = ReturnType<typeof makeSettleOwn>;
  expectTypeOf<Parameters<ReadWide>[3]>().toEqualTypeOf<OwnCompleteness>();
  expectTypeOf<Parameters<SettleOwn>[5]>().toEqualTypeOf<
    { policy: ChecklistReadPolicy; requireComplete: OwnCompleteness } | undefined
  >();
});

it('rechecks only rows that require completeness', async () => {
  const own: ChosenRecords = new Map([['required', []], ['optional', []]]);
  const seen = new Map<string, Seen>([
    ['required', { kind: 'ok', where: [] }],
    ['optional', { kind: 'ok', where: [] }],
  ]);
  const accept = async (selected: ChosenRecords, verdicts: Map<string, Seen>) => {
    expect(verdicts).toBe(seen);
    return new Map([...verdicts].filter(([id]) => selected.has(id)));
  };

  const selected = await acceptCompleteOwn(own, seen, (id) => id === 'required', accept);
  expect([...selected.keys()]).toEqual(['required']);
  const all = await acceptCompleteOwn(own, seen, true, accept);
  expect([...all.keys()]).toEqual(['required', 'optional']);
  expect(await acceptCompleteOwn(own, seen, false, accept)).toBe(seen);
});
