import { expect, it } from 'vitest';
import { EditMemory } from '../../src/app/commands/dealMemory';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { render } from '../../src/cli/output';
import { fail, ok } from '../../src/domain/result';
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


it.each(['failed', 'stopped'] as const)('keeps accepted check memory when the check %s', async (reason) => {
  const { store } = make();
  const dealId = await deal(store);
  const original = { topic: 'Lease', text: 'Earlier term' };
  await store.dispatch(EditMemory, { dealId, ...original });
  store.services.ai.checkAll = async () => fail({
    kind: 'failed',
    ...(reason === 'stopped' ? { reason } : {}),
    message: reason === 'stopped' ? 'The check stopped.' : 'Provider request failed.',
    cause: 'Original failure details',
    agentMemory: { memory: [{ topic: 'Lease', text: 'Ten years' }], memoryNotes: ['An accepted round ended.'] },
  });
  const { dispatch } = createCatalogSession(store);
  const result = await dispatch({ name: 'CheckEverything', input: { dealId } });

  expect(store.get().deals[dealId].memory).toEqual([{ topic: 'Lease', text: 'Ten years' }]);
  expect(result).toMatchObject({
    ok: false,
    error: {
      cause: 'Original failure details',
      memoryNote: {
        memoryTopics: ['Lease'],
        memoryNotes: ['An accepted round ended.', expect.stringMatching(/did not finish/i)],
        undoOpId: expect.any(String),
      },
    },
  });
  const { error } = JSON.parse(render('check', null, result, 'json').text);
  expect(error.memoryNote.memoryTopics).toEqual(['Lease']);
  expect(await dispatch({ name: 'Undo', input: { opId: error.memoryNote.undoOpId } })).toMatchObject({ ok: true });
  expect(store.get().deals[dealId].memory).toEqual([original]);
});

it('keeps the Store check memory when its request is stopped and offers Undo', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const memory = [{ topic: 'Lease', text: 'Ten years' }];
  store.services.ai.checkAll = async () => fail({
    kind: 'failed', reason: 'stopped', message: 'The check stopped.', agentMemory: { memory },
  });

  await store.checkEverything(dealId);

  expect(store.get().deals[dealId].memory).toEqual(memory);
  expect(store.get().ui.toasts.some(({ text }) => /did not finish/i.test(text))).toBe(true);
});

it('keeps accepted memory if the checklist standing cannot be read', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const memory = [{ topic: 'Lease', text: 'Ten years' }];
  store.services.ai.checkAll = async () => ok({
    at: null, checklistItems: 1, itemsInRound: 1, findingsInRound: 0, toReassess: 0, newFindings: 0,
    sample: null, offerDeep: false, memory,
  });
  store.services.ai.checklist = async () => fail({ kind: 'failed', message: 'Could not read the checklist' });
  const { dispatch } = createCatalogSession(store);

  const result = await dispatch({ name: 'CheckEverything', input: { dealId } });

  expect(store.get().deals[dealId].memory).toEqual(memory);
  expect(result).toMatchObject({
    ok: false, error: { message: 'Could not read the checklist', memoryNote: { undoOpId: expect.any(String) } },
  });
});
