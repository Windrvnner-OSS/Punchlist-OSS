// @vitest-environment node
import { expect, test } from 'vitest';
import { changedElsewhere } from '../../src/app/changedElsewhere';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { withCatalogHost } from '../host/dispatchCatalogFixture';
import { processTimeout, seed } from '../host/hostLifecycleHarness';


test('an edit with an old base is refused as changed elsewhere, and a current base lands', async () => {
  let input: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    await store.loadDeal(input.dealId);
    const session = createCatalogSession(store);
    const { dealId, questionId } = input;
    const edit = (value: string, base?: number) => session.dispatch({
      name: 'EditQuestionField', input: { dealId, questionId, field: 'askedBy', value }, base,
    });
    const first = store.get().questions[questionId].rev;
    expect(await edit('Lender A', first)).toMatchObject({ ok: true });
    expect(await edit('Lender B', first))
      .toMatchObject({ ok: false, error: { kind: 'conflict', reason: 'changedElsewhere' } });
    expect(store.get().questions[questionId].askedBy).toBe('Lender A');
    expect(await edit('Lender C')).toMatchObject({ ok: true });
    expect(store.get().questions[questionId].askedBy).toBe('Lender C');
  }, async (options) => { input = await seed(options); });
}, processTimeout);

test('a base that is not a revision number, or on a command that cannot use it, is refused with the fix', async () => {
  let input: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const session = createCatalogSession(store);
    const { dealId, questionId } = input;
    const edit = { dealId, questionId, field: 'askedBy', value: 'Lender A' };
    for (const base of ['3', -1, 1.5, {}]) {
      expect(await session.dispatch({ name: 'EditQuestionField', input: edit, base: base as number }))
        .toMatchObject({ ok: false, error: { kind: 'invalid' } });
    }
    const refused = await session.dispatch({ name: 'DealBrief', input: { dealId }, base: 1 });
    expect(refused).toMatchObject({
      ok: false, error: { kind: 'invalid', fields: { base: expect.stringContaining('leave it out') } },
    });
  }, async (options) => { input = await seed(options); });
}, processTimeout);

test('two edits queued against one revision land once and refuse once', async () => {
  let input: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    await store.loadDeal(input.dealId);
    const session = createCatalogSession(store);
    const { dealId, questionId } = input;
    const base = store.get().questions[questionId].rev;
    const edit = (value: string) => session.dispatch({
      name: 'EditQuestionField', input: { dealId, questionId, field: 'askedBy', value }, base,
    });
    const results = await Promise.all([edit('Lender A'), edit('Lender B')]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ error: { reason: 'changedElsewhere' } });
  }, async (options) => { input = await seed(options); });
}, processTimeout);

test('a valid bulk write or undo with a base is refused, not applied without it', async () => {
  let input: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    await store.loadDeal(input.dealId);
    const session = createCatalogSession(store);
    const { dealId, questionId } = input;
    const first = await session.dispatch({
      name: 'EditQuestionField', input: { dealId, questionId, field: 'askedBy', value: 'Lender A' },
    });
    const opId = (first as { value: { opId: string } }).value.opId;
    for (const request of [
      { name: 'SetQuestionsStatus', input: { dealId, questionIds: [questionId], status: 'closed' } },
      { name: 'Undo', input: { opId } },
    ]) {
      expect(await session.dispatch({ ...request, base: 0 }), request.name)
        .toMatchObject({ ok: false, error: { fields: { base: expect.stringContaining('leave it out') } } });
    }
    expect(store.get().questions[questionId].askedBy).toBe('Lender A');
  }, async (options) => { input = await seed(options); });
}, processTimeout);

test('exactly the edits that name one record take a base', async () => {
  const takes = [
    'EditQuestionField', 'SetQuestionStatus', 'SetResponse', 'RenumberQuestion', 'SetFindingStatus', 'ReviewFinding',
    'EditDeal', 'EditMemory', 'AddParties', 'EditParties', 'RemoveParties',
  ];
  let input: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const session = createCatalogSession(store);
    expect(input.dealId).toBeTruthy();
    for (const { name } of session.describe()) {
      // Attaching a file is refused first for lack of a staged file, whatever else the request carries.
      if (name === 'AttachSelectedFile' || name === 'AttachChatFile') continue;
      const result = await session.dispatch({ name, input: { rows: [] }, base: 0 });
      const refusedBase = !result.ok && JSON.stringify(result.error).includes('leave it out');
      expect(refusedBase, name).toBe(!takes.includes(name));
    }
  }, async (options) => { input = await seed(options); });
}, processTimeout);

test('a deal edit with an old base is refused as changed elsewhere, and a current base lands', async () => {
  let input: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const session = createCatalogSession(store);
    const { dealId } = input;
    const edit = (counterparty: string, base?: number) => session.dispatch({
      name: 'EditDeal', input: { dealId, counterparty }, base,
    });
    const first = store.get().deals[dealId].rev;
    expect(await edit('Acme', first)).toMatchObject({ ok: true });
    expect(await edit('Beta', first))
      .toMatchObject({ ok: false, error: { kind: 'conflict', reason: 'changedElsewhere' } });
    expect(store.get().deals[dealId].counterparty).toBe('Acme');
    expect(await edit('Beta', store.get().deals[dealId].rev)).toMatchObject({ ok: true });
    expect(await edit('Gamma')).toMatchObject({ ok: true });
    expect(store.get().deals[dealId].counterparty).toBe('Gamma');
  }, async (options) => { input = await seed(options); });
}, processTimeout);

test('a changed-elsewhere refusal can identify its record without stale values', () => {
  expect(changedElsewhere('conflict', undefined, 'question')).toStrictEqual({
    kind: 'conflict', message: 'Changed elsewhere', reason: 'changedElsewhere', recordId: 'question',
  });
});
