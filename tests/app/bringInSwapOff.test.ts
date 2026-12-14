// @vitest-environment node
// #91: an item a technology swap turned off (offBySwap) becomes applicable again because a firm list that the deal
// uses (General) now holds it. Bringing the list in must turn it on again (or at least offer it), keeping history;
// a person's explicit off must stay off (linking design, section 5).
import { describe, expect, it } from 'vitest';
import { bringIn } from '../../src/app/checklistImport';
import { EditDeal } from '../../src/app/commands/deals';
import { SetItemsOff, offeredItems } from '../../src/app/commands/checklist';
import { itemId } from '../../src/domain/checklist';
import { expectOk } from '../expectOk';
import { deal, list, pc, settle } from './checklistItemsKit';

const ACCESS = 'Confirm executed site access agreement';

async function swapped(personTurnedOff: boolean) {
  const A = pc('PC A', 'adoe');
  await A.store.boot();
  await bringIn(A.store, list('technology', 'Gas', [ACCESS]));
  await bringIn(A.store, list('technology', 'Storage', ['Storage warranty confirmed']));
  await bringIn(A.store, list('broad', '', ['Insurance is in place']));
  const id = await deal(A, 'Coho', { technology: 'Gas' });
  await settle();
  const item = itemId(id, ACCESS);
  if (personTurnedOff) expectOk(await A.store.dispatch(SetItemsOff, { dealId: id, off: [item] }));
  expectOk(await A.store.dispatch(EditDeal, { dealId: id, technology: 'Storage', swap: true }));
  expect(A.store.get().items[item].off, 'precondition: the item is off after the swap').toBe(true);
  expect(!!A.store.get().items[item].offBySwap).toBe(!personTurnedOff);
  // the firm now requires the item in General, which the deal uses whatever its technology
  expectOk(await bringIn(A.store, list('broad', '', ['Insurance is in place', ACCESS])));
  await settle();
  return { A, id, item };
}

describe('#91 a firm list bring-in and an item a swap switched off', () => {
  it('control: an item a person turned off stays off after the bring-in', async () => {
    const { A, item } = await swapped(true);
    expect(A.store.get().items[item].off).toBe(true);
  });

  it('an item a swap turned off is on again once General requires it', async () => {
    const { A, id, item } = await swapped(false);
    expect(A.store.get().items[item].off).toBe(false);
    expect(offeredItems(A.store.get(), id).some((wanted) => wanted.text === ACCESS)).toBe(false);
  });
});
