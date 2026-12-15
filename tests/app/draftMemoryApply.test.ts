import { expect, it } from 'vitest';
import { RequestQuestionDraft } from '../../src/app/actions/requestQuestionDraft';
import { runDraftAll } from '../../src/app/actions/draftAll';
import { render } from '../../src/cli/output';
import { deferred } from '../host/hostLifecycleHarness';
import { EditMemory } from '../../src/app/commands/dealMemory';
import { CreateQuestion } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { ok } from '../../src/domain/result';
import { deal, make } from './conversationsKit';

async function question(store: ReturnType<typeof make>['store'], dealId: string, text: string) {
  const result = await store.dispatch(CreateQuestion, { dealId, text });
  expect(result).toMatchObject({ ok: true });
  const question = Object.values(store.get().questions).find((candidate) => candidate.text === text);
  if (!question) throw new Error('Question was not created');
  return question.id;
}

it('keeps an unrelated edit and lets one Undo restore the draft’s memory changes', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const questionId = await question(store, dealId, 'Which lease term applies?');
  const before = [{ topic: 'Notes', text: 'Typed while drafting' }];
  store.services.ai.draft = async () => {
    expect(await store.dispatch(EditMemory, { dealId, ...before[0] })).toMatchObject({ ok: true });
    return ok({
      status: 'found', text: 'The lease runs for ten years.', sources: [],
      memory: [{ topic: 'Lease', text: 'Ten years' }, { topic: 'Other', text: 'Further evidence' }],
    });
  };

  const result = await RequestQuestionDraft.run(store, { dealId, questionId });

  expect(result).toMatchObject({
    ok: true, value: { outcome: 'drafted', memoryTopics: ['Lease', 'Other'], undoOpId: expect.any(String) },
  });
  if (!result.ok) throw new Error('Draft did not finish');
  expect(store.get().deals[dealId].memory.map(({ topic }) => topic)).toEqual(['Notes', 'Lease', 'Other']);
  const { dispatch } = createCatalogSession(store);
  const { undoOpId } = result.value as { undoOpId: string };
  expect(await dispatch({ name: 'Undo', input: { opId: undoOpId } })).toMatchObject({ ok: true });
  expect(store.get().deals[dealId].memory).toEqual(before);
});

it('applies the last completed change per topic once for a batch', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const initial = [{ topic: 'Lease', text: 'Original term' }];
  expect(await store.dispatch(EditMemory, { dealId, ...initial[0] })).toMatchObject({ ok: true });
  const first = await question(store, dealId, 'Which lease term applies?');
  const second = await question(store, dealId, 'Did the lease term change?');
  const later = deferred<void>();
  store.services.ai.draft = async ({ questionId }) => {
    if (questionId === second) await later.promise;
    return ok({
      status: 'found', text: 'The lease runs for ten years.', sources: [],
      memory: questionId === first
        ? [{ topic: 'Lease', text: 'Earlier term' }, { topic: 'Facility', text: 'Facility evidence' }]
        : [{ topic: 'Lease', text: 'Ten years' }],
    });
  };

  const before = store.get().deals[dealId].rev;
  const run = runDraftAll(store, dealId);
  await expect.poll(() => store.get().questions[first].draft?.status).toBe('found');
  expect(store.get().deals[dealId].memory).toEqual(initial);
  later.resolve();
  const result = await run;

  expect(result).toMatchObject({
    ok: true, value: [
      { questionId: first, outcome: 'drafted' },
      { questionId: second, outcome: 'drafted', memoryTopics: ['Lease', 'Facility'], undoOpId: expect.any(String) },
    ],
  });
  if (!result.ok) throw new Error('Draft batch did not finish');
  expect(store.get().deals[dealId]).toMatchObject({
    rev: before + 1, memory: [
      { topic: 'Lease', text: 'Ten years' }, { topic: 'Facility', text: 'Facility evidence' },
    ],
  });
  const reply = render('draft all', null, ok({ kind: 'action', data: result.value }), 'text');
  expect(reply.text).toContain('"Lease"');
  expect(reply.text).toContain('"Facility"');
  const { dispatch } = createCatalogSession(store);
  const opId = (result.value.at(-1) as { undoOpId: string }).undoOpId;
  expect(await dispatch({ name: 'Undo', input: { opId } })).toMatchObject({ ok: true });
  expect(store.get().deals[dealId].memory).toEqual(initial);
});
