import { expect, test } from 'vitest';
import { CheckEverything } from '../../src/app/actions/checkEverything';
import { EditMemory } from '../../src/app/commands/dealMemory';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { render } from '../../src/cli/output';
import { fail, ok } from '../../src/domain/result';
import { deal, make } from './conversationsKit';

test('one undo restores every memory topic written by a deal chat', async () => {
  const { store } = make({ ai: { answer: async () => ok({
    text: 'The lease runs for ten years.', sources: [],
    memory: [{ topic: 'Lease', text: 'Ten years' }, { topic: 'Draft', text: null }],
  }) } });
  const dealId = await deal(store);
  expect(await store.dispatch(EditMemory, { dealId, topic: 'Draft', text: 'Earlier draft' })).toMatchObject({
    ok: true,
  });
  const before = store.get().deals[dealId];
  const { dispatch } = createCatalogSession(store);
  const asked = await dispatch({ name: 'Chat', input: { dealId, message: 'What is the lease term?' } });
  expect(store.get().deals[dealId]).toMatchObject({
    rev: before.rev + 1, memory: [{ topic: 'Lease', text: 'Ten years' }],
  });
  if (!asked.ok || asked.value.kind !== 'action') throw new Error('No chat answer');
  const { undoOpId } = asked.value.data as { undoOpId: string };
  expect(await dispatch({ name: 'Undo', input: { opId: undoOpId } })).toMatchObject({ ok: true });
  expect(store.get().deals[dealId].memory).toEqual(before.memory);
});

test('a check applies changed topics over an unrelated user edit made while the check was running', async () => {
  const { store } = make();
  const dealId = await deal(store);
  store.services.ai.checkAll = async () => {
    const edit = await store.dispatch(EditMemory, { dealId, topic: 'Notes', text: 'Typed during check' });
    expect(edit).toMatchObject({ ok: true });
    return ok({
      at: null, checklistItems: 1, itemsInRound: 1, findingsInRound: 0, toReassess: 0, newFindings: 0,
      sample: null, offerDeep: false, memory: [{ topic: 'Lease', text: 'Ten years' }],
    });
  };
  const { dispatch } = createCatalogSession(store);
  const result = await dispatch({ name: 'CheckEverything', input: { dealId } });
  expect(result).toMatchObject({ ok: true });
  expect(store.get().deals[dealId].memory).toEqual([
    { topic: 'Notes', text: 'Typed during check' }, { topic: 'Lease', text: 'Ten years' },
  ]);
  if (!result.ok || result.value.kind !== 'action') throw new Error('No check result');
  const { undoOpId } = result.value.data as { undoOpId: string };
  expect(await dispatch({ name: 'Undo', input: { opId: undoOpId } })).toMatchObject({ ok: true });
  expect(store.get().deals[dealId].memory).toEqual([{ topic: 'Notes', text: 'Typed during check' }]);
});

test('a check leaves deal memory untouched when standing cannot be read', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const before = store.get().deals[dealId].memory;
  store.services.ai.checkAll = async () => ok({
    at: null, checklistItems: 1, itemsInRound: 1, findingsInRound: 0, toReassess: 0, newFindings: 0,
    sample: null, offerDeep: false, memory: [{ topic: 'Lease', text: 'Ten years' }],
  });
  const error = { kind: 'unreachable', message: 'The checklist could not be read' } as const;
  store.services.ai.checklist = async () => fail(error);

  expect(await CheckEverything.run(store, { dealId })).toEqual(fail(error));
  expect(store.get().deals[dealId].memory).toEqual(before);
});

test.each([
  ['ask', 'Chat', { message: 'What is the lease term?' }],
  ['check', 'CheckEverything', {}],
])('%s lists changed topics, notes and the Undo handle in both CLI formats', async (command, name, input) => {
  const changed = {
    memory: [{ topic: 'Lease', text: 'Ten years' }],
    memoryNotes: ['Memory topic "other/file" was not shown to the model.'],
  };
  const { store } = make({ ai: {
    answer: async () => ok({ text: 'Read the lease.', sources: [], ...changed }),
    checkAll: async () => ok({
      at: null, checklistItems: 1, itemsInRound: 1, findingsInRound: 0, toReassess: 0, newFindings: 0,
      sample: null, offerDeep: false, ...changed,
    }),
  } });
  const dealId = await deal(store);
  const result = await createCatalogSession(store).dispatch({ name, input: { dealId, ...input } });
  const text = render(command, null, result, 'text');
  expect(text.code).toBe(0);
  expect(text.text).toContain('"Lease"');
  expect(text.text).toContain('was not shown to the model');
  expect(text.text).not.toContain('Ten years');
  const json = render(command, null, result, 'json');
  expect(JSON.parse(json.text).data).toMatchObject({
    memoryTopics: ['Lease'], memoryNotes: changed.memoryNotes, undoOpId: expect.any(String),
  });
});
