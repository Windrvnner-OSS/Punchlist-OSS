import { expect, it } from 'vitest';
import { EditMemory } from '../../src/app/commands/dealMemory';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { render } from '../../src/cli/output';
import { ok } from '../../src/domain/result';
import { deal, make } from './conversationsKit';

it.each([
  { mode: 'standard', deep: true },
  { mode: 'quick', deep: false },
])('applies $mode check memory once and returns the changed topics with one Undo', async ({ deep }) => {
  const { store } = make();
  const dealId = await deal(store);
  const original = { topic: 'Lease', text: 'Earlier term' };
  const added = { topic: 'Notes', text: 'Typed while checking' };
  expect(await store.dispatch(EditMemory, { dealId, ...original })).toMatchObject({ ok: true });
  let editedRev = 0;
  store.services.ai.checkAll = async (input) => {
    expect(input).toMatchObject({ dealId, deep });
    expect(await store.dispatch(EditMemory, { dealId, ...added })).toMatchObject({ ok: true });
    editedRev = store.get().deals[dealId].rev;
    return ok({
      at: null, checklistItems: 1, itemsInRound: 1, findingsInRound: 0, toReassess: 0, newFindings: 0,
      sample: null, offerDeep: false,
      memory: [{ topic: 'Lease', text: 'Ten years' }, { topic: 'Facility', text: 'Amended' }],
    });
  };
  const { dispatch } = createCatalogSession(store);

  const result = await dispatch({ name: 'CheckEverything', input: { dealId, deep } });

  expect(store.get().deals[dealId]).toMatchObject({
    rev: editedRev + 1,
    memory: [{ topic: 'Lease', text: 'Ten years' }, added, { topic: 'Facility', text: 'Amended' }],
  });
  const text = render('check', null, result, 'text');
  expect(text.code).toBe(0);
  expect(text.text).toContain('"Lease"');
  expect(text.text).toContain('"Facility"');
  const json = render('check', null, result, 'json');
  const { data } = JSON.parse(json.text);
  expect(data).toMatchObject({ memoryTopics: ['Lease', 'Facility'], undoOpId: expect.any(String) });

  expect(await dispatch({ name: 'Undo', input: { opId: data.undoOpId } })).toMatchObject({ ok: true });
  expect(store.get().deals[dealId].memory).toEqual([original, added]);
});
