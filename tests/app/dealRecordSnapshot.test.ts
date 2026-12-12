import { expect, it } from 'vitest';
import { dealRecordSnapshot } from '../../src/app/dealRecordSnapshot';
import { initialState } from '../../src/app/state';

it('shares the other deals’ checklist items only when the loaded deal has no items', () => {
  const state = initialState();
  const item = { id: 'item', dealId: 'another' } as typeof state.items[string];
  state.items[item.id] = item;

  const empty = dealRecordSnapshot(state, false);
  expect(empty.items).toBe(state.items);

  const populated = dealRecordSnapshot(state, true);
  expect(populated.items).not.toBe(state.items);
  expect(populated.items[item.id]).toBe(item);
  delete populated.items[item.id];
  expect(state.items[item.id]).toBe(item);
});
