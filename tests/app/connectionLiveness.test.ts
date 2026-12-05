// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { resultValue } from '../../src/domain/result';
import { seedCatalogPortfolio, withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { processTimeout, seed } from '../desktop/hostLifecycleHarness';

// #1739: Outside connections share one session, so each request carries its own connection's signal.
test('a request from a connection that has closed is refused, and its Undo never reaches the Store', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const shared = createCatalogSession(store, { kind: 'outside' });
    const { dealId, questionId } = input;
    const edited = resultValue(await shared.dispatch({
      name: 'EditQuestionField', input: { dealId, questionId, field: 'text', value: 'Revised' },
    }));
    if (edited.kind !== 'command') throw new Error('Expected command');
    const closed = AbortSignal.abort();
    expect(await shared.dispatch({ name: 'Undo', input: { opId: edited.opId } }, closed)).toMatchObject({
      ok: false, error: { kind: 'notFound' },
    });
    expect(store.get().questions[questionId].text).toBe('Revised');
    const preview = await shared.dispatch({ name: 'DeleteQuestion', input: { dealId, questionId } }, closed);
    expect(preview).toMatchObject({ ok: false, error: { kind: 'notFound' } });
    expect(await shared.dispatch({ name: 'Undo', input: { opId: edited.opId } })).toMatchObject({ ok: true });
  }, async (options) => { input = await seed(options); });
}, processTimeout);

test('a receipt from the shared session expires after its lifetime, as the host configures it', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    let clock = 0;
    const shared = createCatalogSession(store, { kind: 'outside' }, undefined, 'hosted', {
      lifetimeMs: 1000, now: () => clock,
    });
    const { dealId, questionId } = input;
    const request = { name: 'DeleteQuestion', input: { dealId, questionId } };
    const kept = resultValue(await shared.dispatch(request));
    const lapsed = resultValue(await shared.dispatch(request));
    if (kept.kind !== 'confirmation' || lapsed.kind !== 'confirmation') throw new Error('Expected confirmation');
    clock = 1001;
    expect(await shared.confirm(lapsed.receipt, { kind: 'approve' })).toMatchObject({
      ok: false, error: { kind: 'notFound' },
    });
    expect(shared.hasReceipt(kept.receipt)).toBe(false);
  }, async (options) => { input = await seed(options); });
}, processTimeout);

test('a second connection\'s import preview replaces the first one\'s receipt in the shared session', async () => {
  let seeded!: Awaited<ReturnType<typeof seedCatalogPortfolio>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const { dealId } = seeded;
    await store.loadDeal(dealId);
    const shared = createCatalogSession(store, { kind: 'outside' });
    const rows = [{
      n: 1, text: 'Has the lender signed the waiver?', askedBy: 'Lender A', received: '', workstream: '',
      priority: '' as const, response: '', respondedBy: '', responded: '', status: '' as const,
    }];
    const request = { name: 'ApplyQaImport', input: { dealId, rows } };
    const first = resultValue(await shared.dispatch(request, new AbortController().signal));
    const second = resultValue(await shared.dispatch(request, new AbortController().signal));
    if (first.kind !== 'confirmation' || second.kind !== 'confirmation') throw new Error('Expected confirmation');
    expect(shared.hasReceipt(first.receipt)).toBe(false);
    expect(shared.hasReceipt(second.receipt)).toBe(true);
  }, async (options) => { seeded = await seedCatalogPortfolio(options); });
}, processTimeout);

test('a connection that closes while its Undo reads the journal never reaches the Store', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const shared = createCatalogSession(store, { kind: 'outside' });
    const { dealId, questionId } = input;
    const edited = resultValue(await shared.dispatch({
      name: 'EditQuestionField', input: { dealId, questionId, field: 'text', value: 'Revised' },
    }));
    if (edited.kind !== 'command') throw new Error('Expected command');
    const connection = new AbortController();
    const repo = store.services.repo;
    const read = repo.get.bind(repo);
    const spy = vi.spyOn(repo, 'get').mockImplementation(async (...args) => {
      const value = await read(...args);
      connection.abort();
      return value;
    });
    const result = await shared.dispatch({ name: 'Undo', input: { opId: edited.opId } }, connection.signal);
    spy.mockRestore();
    expect(result).toMatchObject({ ok: false, error: { kind: 'notFound' } });
    expect(store.get().questions[questionId].text).toBe('Revised');
  }, async (options) => { input = await seed(options); });
}, processTimeout);

test('a deal delete begun on one connection is finished by another after the first closed', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const shared = createCatalogSession(store, { kind: 'outside' });
    const first = new AbortController();
    const request = { name: 'DeleteDeal', input: { dealId: input.dealId } };
    const begun = resultValue(await shared.dispatch(request, first.signal));
    if (begun.kind !== 'confirmation') throw new Error('Expected confirmation');
    first.abort();
    const name = store.get().deals[input.dealId].name;
    const named = resultValue(await shared.confirm(begun.receipt, { kind: 'typeName', name }));
    if (named.kind !== 'confirmation') throw new Error('Expected a final confirmation');
    expect(await shared.confirm(named.receipt, { kind: 'approve' })).toMatchObject({ ok: true });
    expect(store.get().deals[input.dealId]).toBeUndefined();
  }, async (options) => { input = await seed(options); });
}, processTimeout);
