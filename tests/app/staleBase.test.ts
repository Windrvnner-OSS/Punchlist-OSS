// @vitest-environment node
import { expect, test } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { hostedEntry } from '../../src/app/catalog';
import { catalogPolicy, hostedPolicy } from '../../src/app/catalogPolicy';
import { acceptsBase } from '../../src/app/staleBase';
import { withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { processTimeout, seed } from '../desktop/hostLifecycleHarness';

const outside = { kind: 'outside' } as const;

test('an edit with an old base is refused as changed elsewhere, and a current base lands', async () => {
  let input: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    await store.loadDeal(input.dealId);
    const session = createCatalogSession(store, outside);
    const { dealId, questionId } = input;
    const edit = (value: string, base?: number) => session.dispatch({
      name: 'EditQuestionField', input: { dealId, questionId, field: 'askedBy', value }, base,
    });
    const first = store.get().questions[questionId].rev;
    expect(await edit('Lender A', first)).toMatchObject({ ok: true });
    expect(await edit('Lender B', first)).toMatchObject({ ok: false, error: { kind: 'conflict', reason: 'changedElsewhere' } });
    expect(store.get().questions[questionId].askedBy).toBe('Lender A');
    expect(await edit('Lender C')).toMatchObject({ ok: true });
    expect(store.get().questions[questionId].askedBy).toBe('Lender C');
  }, async (options) => { input = await seed(options); });
}, processTimeout);

test('a base that is not a revision number, or on a command that cannot use it, is refused with the fix', async () => {
  let input: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const session = createCatalogSession(store, outside);
    const { dealId, questionId } = input;
    const edit = { dealId, questionId, field: 'askedBy', value: 'Lender A' };
    for (const base of ['3', -1, 1.5, {}]) {
      expect(await session.dispatch({ name: 'EditQuestionField', input: edit, base: base as number }))
        .toMatchObject({ ok: false, error: { kind: 'invalid' } });
    }
    const refused = await session.dispatch({ name: 'DealBrief', input: { dealId }, base: 1 });
    expect(refused).toMatchObject({ ok: false, error: { kind: 'invalid', fields: { base: expect.stringContaining('leave it out') } } });
  }, async (options) => { input = await seed(options); });
}, processTimeout);

test('every public entry either takes a base or refuses it, never ignores it', async () => {
  let input: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const session = createCatalogSession(store, outside);
    expect(input.dealId).toBeTruthy();
    for (const [name] of catalogPolicy.filter(([entry]) => hostedPolicy(entry))) {
      const entry = hostedEntry(name)!;
      const result = await session.dispatch({ name, input: {}, base: 0 });
      const message = result.ok ? '' : JSON.stringify(result.error);
      expect(message.includes('leave it out'), name).toBe(!acceptsBase(entry));
    }
  }, async (options) => { input = await seed(options); });
}, processTimeout);
