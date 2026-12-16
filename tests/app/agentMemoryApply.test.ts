import { expect, test, vi } from 'vitest';
import { applyBackgroundAgentMemory, retainRefusedMemory } from '../../src/app/agentMemory';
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

test('a failed deal chat keeps its provider failure and offers one undo for accepted edits', async () => {
  const failure = { kind: 'failed', message: 'The documents could not be read', cause: 'Provider refused' } as const;
  const { store } = make({ ai: { answer: async () => fail({
    ...failure, agentMemory: { memory: [{ topic: 'Lease', text: 'Ten years' }, { topic: 'Draft', text: null }] },
  }) } });
  const dealId = await deal(store);
  expect(await store.dispatch(EditMemory, { dealId, topic: 'Draft', text: 'Earlier draft' })).toMatchObject({
    ok: true,
  });
  const before = store.get().deals[dealId];
  const { dispatch } = createCatalogSession(store);
  const asked = await dispatch({ name: 'Chat', input: { dealId, message: 'What is the lease term?' } });
  expect(asked).toMatchObject({
    ok: false, error: { ...failure, memoryNote: { memoryTopics: ['Lease', 'Draft'], undoOpId: expect.any(String) } },
  });
  expect(store.get().deals[dealId]).toMatchObject({
    rev: before.rev + 1, memory: [{ topic: 'Lease', text: 'Ten years' }],
  });
  if (asked.ok || !asked.error.memoryNote?.undoOpId) throw new Error('No memory undo');
  const { undoOpId } = asked.error.memoryNote;
  expect(render('ask', null, asked, 'text')).toMatchObject({
    code: 1, text: expect.stringContaining(undoOpId),
  });
  expect(JSON.parse(render('ask', null, asked, 'json').text).error).toMatchObject({
    cause: failure.cause, memoryNote: { undoOpId },
  });
  expect(await dispatch({ name: 'Undo', input: { opId: undoOpId } })).toMatchObject({ ok: true });
  expect(store.get().deals[dealId].memory).toEqual(before.memory);
});

test.each([
  ['successful model reply', false],
  ['failed model reply', true],
])('a refused reply save preserves diagnostics and one memory undo after a %s', async (_reply, modelFailed) => {
  const memory = [{ topic: 'Lease', text: 'Ten years' }, { topic: 'Draft', text: null }];
  const { store } = make({ ai: { answer: async () => modelFailed
    ? fail({
      kind: 'failed', message: 'The model could not answer', cause: 'Provider refused', agentMemory: { memory },
    })
    : ok({ text: 'The lease runs for ten years.', sources: [], memory }),
  } });
  const dealId = await deal(store);
  expect(await store.dispatch(EditMemory, { dealId, topic: 'Draft', text: 'Earlier draft' })).toMatchObject({
    ok: true,
  });
  const before = store.get().deals[dealId];
  const save = store.setThread.bind(store);
  vi.spyOn(store, 'setThread').mockImplementation(async (key, messages) => {
    const reply = messages.at(-1);
    if (reply?.role === 'ai' && reply.state !== 'pending') {
      return fail({ kind: 'storageFull', message: 'Could not save reply', cause: 'No space for conversation' });
    }
    return save(key, messages);
  });
  const { dispatch } = createCatalogSession(store);
  const asked = await dispatch({ name: 'Chat', input: { dealId, message: 'What is the lease term?' } });
  const output = render('ask', null, asked, 'text');
  expect(output.code).toBe(1);
  expect(output.text).toContain('Could not save reply');
  expect(output.text).toContain('No space for conversation');
  if (modelFailed) {
    expect(output.text).toContain('The model could not answer');
    expect(output.text).toContain('Provider refused');
  }
  expect(asked).toMatchObject({
    ok: false,
    error: { kind: 'storageFull', memoryNote: { memoryTopics: ['Lease', 'Draft'], undoOpId: expect.any(String) } },
  });
  expect(store.get().deals[dealId]).toMatchObject({
    rev: before.rev + 1, memory: [{ topic: 'Lease', text: 'Ten years' }],
  });
  if (asked.ok || !asked.error.memoryNote?.undoOpId) throw new Error('No memory undo');
  const { undoOpId } = asked.error.memoryNote;
  expect(await dispatch({ name: 'Undo', input: { opId: undoOpId } })).toMatchObject({ ok: true });
  expect(store.get().deals[dealId].memory).toEqual(before.memory);
});

test.each(['Chat', 'CheckEverything'])('%s hands memory its save refused to the retry queue', async (name) => {
  const { store } = make({ ai: { answer: async () => ok({
    text: 'The lease runs for ten years.', sources: [], memory: [{ topic: 'Lease', text: 'Ten years' }],
  }) } });
  store.services.ai.checkAll = async () => ok({
    at: null, checklistItems: 1, itemsInRound: 1, findingsInRound: 0, toReassess: 0, newFindings: 0,
    sample: null, offerDeep: false, memory: [{ topic: 'Lease', text: 'Ten years' }],
  });
  const dealId = await deal(store);
  const retained = vi.fn();
  retainRefusedMemory(store, retained);
  vi.spyOn(store, 'writeAgentMemory').mockResolvedValue(fail({ kind: 'failed', message: 'Storage is full.' }));
  const input = name === 'Chat' ? { dealId, message: 'What is the lease term?' } : { dealId };
  await createCatalogSession(store).dispatch({ name, input } as never);
  expect(retained).toHaveBeenCalledWith(dealId, expect.objectContaining({
    memory: [{ topic: 'Lease', text: 'Ten years' }],
  }));
});

test('a background save the retry queue owns is not queued a second time when refused', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const retained = vi.fn();
  retainRefusedMemory(store, retained);
  vi.spyOn(store, 'writeAgentMemory').mockResolvedValue(fail({ kind: 'failed', message: 'Storage is full.' }));
  const memory = [{ topic: 'Lease', text: 'Ten years' }];
  expect(await applyBackgroundAgentMemory(store, dealId, { memory }, undefined)).toBe(false);
  expect(retained).not.toHaveBeenCalled();
});
