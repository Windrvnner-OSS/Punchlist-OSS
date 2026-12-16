import { expect, it } from 'vitest';
import { RequestQuestionDraft } from '../../src/app/actions/requestQuestionDraft';
import { runDraftAll } from '../../src/app/actions/draftAll';
import { render } from '../../src/cli/output';
import { deferred } from '../host/hostLifecycleHarness';
import { DiscardDraft } from '../../src/app/commands/drafts';
import { EditMemory } from '../../src/app/commands/dealMemory';
import { CreateQuestion } from '../../src/app/commands/questions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { fail, ok } from '../../src/domain/result';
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
  expect(await store.dispatch(DiscardDraft, { dealId, questionId })).toMatchObject({ ok: true });
  const { dispatch } = createCatalogSession(store);
  const { undoOpId } = result.value as { undoOpId: string };
  expect(await dispatch({ name: 'Undo', input: { opId: undoOpId } })).toMatchObject({ ok: true });
  expect(store.get().deals[dealId].memory).toEqual(before);
});

it('saves each batch reply with its memory and offers a single Undo for the batch', async () => {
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
  expect(store.get().deals[dealId].memory).toEqual([
    { topic: 'Lease', text: 'Earlier term' }, { topic: 'Facility', text: 'Facility evidence' },
  ]);
  const edited = { topic: 'Facility', text: 'Edited between drafts' };
  expect(await store.dispatch(EditMemory, { dealId, ...edited })).toMatchObject({ ok: true });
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
    rev: before + 3, memory: [{ topic: 'Lease', text: 'Ten years' }, edited],
  });
  const reply = render('draft all', null, ok({ kind: 'action', data: result.value }), 'text');
  expect(reply.text).toContain('"Lease"');
  expect(reply.text).toContain('"Facility"');
  const { dispatch } = createCatalogSession(store);
  const opId = (result.value.at(-1) as { undoOpId: string }).undoOpId;
  expect(await dispatch({ name: 'Undo', input: { opId } })).toMatchObject({ ok: true });
  expect(store.get().deals[dealId].memory).toEqual([...initial, edited]);
});

it('keeps accepted memory when drafting fails and reports that the run did not finish', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const questionId = await question(store, dealId, 'Which lease term applies?');
  const memory = [{ topic: 'Lease', text: 'Ten years' }];
  store.services.ai.draft = async () => fail({
    kind: 'failed', message: 'The provider refused the next round', agentMemory: { memory },
  });

  const result = await RequestQuestionDraft.run(store, { dealId, questionId });

  expect(result).toMatchObject({
    ok: true, value: {
      outcome: 'failed', error: 'The provider refused the next round',
      memoryNotes: [expect.stringMatching(/did not finish/i)], undoOpId: expect.any(String),
    },
  });
  expect(store.get().deals[dealId].memory).toEqual(memory);
});

it('keeps accepted memory after the draft request is discarded', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const questionId = await question(store, dealId, 'Which lease term applies?');
  const issued = deferred<void>();
  const answer = deferred<void>();
  const memory = [{ topic: 'Lease', text: 'Ten years' }];
  store.services.ai.draft = async () => {
    issued.resolve();
    await answer.promise;
    return ok({ status: 'found', text: 'The lease runs for ten years.', sources: [], memory });
  };
  const draft = RequestQuestionDraft.run(store, { dealId, questionId });
  await issued.promise;
  try {
    expect(await store.dispatch(DiscardDraft, { dealId, questionId })).toMatchObject({ ok: true });
  } finally {
    answer.resolve();
  }
  expect(await draft).toMatchObject({
    ok: true, value: { outcome: 'gone', memoryTopics: ['Lease'], undoOpId: expect.any(String) },
  });
  expect(store.get().deals[dealId].memory).toEqual(memory);
  expect(store.get().questions[questionId].draft).toBeUndefined();
});

it('keeps the first draft’s memory Undo through journal pruning in a long batch', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const first = await question(store, dealId, 'Which lease term applies?');
  for (let index = 0; index < 130; index++) {
    await question(store, dealId, `Which lease terms apply to parcel ${index}?`);
  }
  const memory = [{ topic: 'Lease', text: 'Ten years' }];
  store.services.ai.draft = async ({ questionId }) => ok({
    status: 'found', text: 'The lease runs for ten years.', sources: [],
    ...(questionId === first ? { memory } : {}),
  });

  const result = await runDraftAll(store, dealId);
  if (!result.ok) throw new Error('Draft batch did not finish');
  const last = result.value.at(-1);
  expect(last).toMatchObject({ memoryTopics: ['Lease'], undoOpId: expect.any(String) });
  expect(await store.undo(last!.undoOpId!)).toMatchObject({ ok: true });
  expect(store.get().deals[dealId].memory).toEqual([]);
});
