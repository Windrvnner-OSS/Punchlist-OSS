import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import type { State } from '../../src/app/state';
import { Operation } from '../../src/domain/model';
import { resultValue, fail } from '../../src/domain/result';
import { withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { deferred, seed } from '../desktop/hostLifecycleHarness';

test('Retry refuses an absent or unreadable operation and one owned by a live window', async () => {
  await withCatalogHost(async (host) => {
    const { store, backend: { repo } } = host.active()!;
    const peer = createCatalogSession(store, { kind: 'outside' });
    const opId = store.services.ids.next('op');
    const request = { name: 'Retry', input: { opId } };
    await expect(peer.dispatch(request)).resolves.toMatchObject({ ok: false, error: { kind: 'notFound' } });
    const unreadable = vi.spyOn(repo, 'get').mockResolvedValueOnce(fail({
      kind: 'unreachable', message: 'Journal is locked',
    }));
    try {
      await expect(peer.dispatch(request)).resolves.toMatchObject({
        ok: false, error: { kind: 'unreachable', message: 'Journal is locked' },
      });
    } finally {
      unreadable.mockRestore();
    }
    const window = 'other-window';
    const now = store.services.clock.now();
    resultValue(store.services.local.write('alive', { [window]: now }));
    const operation = Operation.parse({
      id: opId, state: 'pending', command: 'EditQuestionField', input: {}, targets: [], window, startedAt: now,
    });
    resultValue(await repo.transaction({ writes: [{ kind: 'op', id: opId, data: operation, expectedRev: null }] }));
    const transaction = vi.spyOn(repo, 'transaction');
    try {
      await expect(peer.dispatch(request)).resolves.toMatchObject({
        ok: false, error: { kind: 'rejected', message: 'This action is still running in another window' },
      });
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      transaction.mockRestore();
    }
  });
});

test.each(['session', 'actor'] as const)('Retry rechecks its %s after awaiting a base record', async (change) => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend: { repo } } = host.active()!;
    const { dealId, questionId } = input;
    await store.loadDeal(dealId, { gaps: false });
    const original = resultValue(await repo.get('question', questionId))!;
    const opId = store.services.ids.next('op');
    const operation = Operation.parse({
      id: opId, dealId, command: 'EditQuestionField', state: 'interrupted', input, targets: [questionId],
      baseRevs: { [questionId]: original.rev }, startedAt: store.services.clock.now(),
    });
    resultValue(await repo.transaction({ writes: [{ kind: 'op', id: opId, data: operation, expectedRev: null }] }));
    const entered = deferred<void>();
    const release = deferred<void>();
    const read = repo.get.bind(repo);
    const block = vi.spyOn(repo, 'get').mockImplementation(async (kind, id) => {
      if (kind === 'question' && id === questionId) {
        entered.resolve();
        await release.promise;
      }
      return read(kind, id);
    });
    const writes = vi.spyOn(repo, 'transaction');
    const peer = createCatalogSession(store, { kind: 'desktop', window: true });
    const pending = peer.dispatch({ name: 'Retry', input: { opId } });
    try {
      await entered.promise;
      if (change === 'session') {
        peer.dispose();
      } else {
        const state = store.get();
        if (!state.user) throw new Error('Expected the original sign-in');
        const fixture = store as unknown as { set(state: State): void };
        fixture.set({ ...state, user: { ...state.user, name: 'Replacement actor' } });
      }
      release.resolve();
      await expect(pending).resolves.toMatchObject({
        ok: false, error: { kind: change === 'session' ? 'notFound' : 'conflict' },
      });
      expect(writes).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await pending;
      writes.mockRestore();
      block.mockRestore();
    }
  }, async (options) => { input = await seed(options); });
});

test.each([true, false])('an unjournaled Undo notice checks its original revision (changed: %s)', async (changed) => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend: { repo } } = host.active()!;
    const window = createCatalogSession(store, { kind: 'desktop', window: true });
    const edit = resultValue(await window.dispatch({ name: 'EditQuestionField', input }));
    if (edit.kind !== 'command') throw new Error('Expected edit');
    const refusal = vi.spyOn(repo, 'transaction').mockResolvedValueOnce(fail({
      kind: 'unreachable', message: 'Journal is locked',
    }));
    try {
      expect(await window.dispatch({ name: 'Undo', input: { opId: edit.opId } })).toMatchObject({ ok: false });
    } finally {
      refusal.mockRestore();
    }
    const notice = store.get().ui.toasts.find(({ action }) => action?.label === 'Retry');
    const original = resultValue(await repo.get('op', edit.opId))!;
    if (changed) {
      resultValue(await repo.transaction({
        writes: [{ kind: 'op', id: edit.opId, data: original.envelope.data, expectedRev: original.rev }],
      }));
    }
    const writes = vi.spyOn(repo, 'transaction');
    try {
      const result = await window.dispatch({ name: 'RunNotice', input: { intentId: notice?.action?.intentId } });
      if (changed) {
        expect(result).toMatchObject({ ok: false, error: { kind: 'conflict', recordId: edit.opId } });
        expect(writes).not.toHaveBeenCalled();
      } else {
        expect(result).toMatchObject({ ok: true, value: { kind: 'command' } });
      }
      const receipt = Operation.parse(resultValue(await repo.get('op', edit.opId))!.envelope.data);
      expect(Boolean(receipt.undoneBy)).toBe(!changed);
    } finally {
      writes.mockRestore();
    }
  }, async (options) => { input = await seed(options); });
});
