// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { waitForStep } from '../deadlines';
import { expect, test, vi } from 'vitest';
import { EditQuestionField } from '../../src/app/commands/questions';
import type { Store } from '../../src/app/store';
import type { Operation } from '../../src/domain/model';
import { ok } from '../../src/domain/result';
import { createCatalogPeer } from '../../src/host/catalogPeer';
import { withCatalogHost } from './dispatchCatalogFixture';
import { fixture, gate, processTimeout, readDurable, seed } from './hostLifecycleHarness';

type Input = Awaited<ReturnType<typeof seed>>;

test('host shutdown finishes an admitted catalog edit that has not entered the Store', async () => {
  let input: Input;
  await withCatalogHost(async (host, options) => {
    const { store } = host.active()!;
    const entered = gate<void>();
    const quiescing = noticeQuiesce(store);
    const release = gate<void>();
    const catalog = createCatalogPeer(new AbortController().signal);
    const edit = host.accept<unknown>(async (runtime) => {
      entered.resolve();
      await release.promise;
      return catalog(runtime, { method: 'catalog.dispatch', payload: { name: 'EditQuestionField', input } });
    });
    let closing: Promise<void> | undefined;
    try {
      await waitForStep(entered.promise, 'the admitted edit to enter the catalog', 25_000);
      closing = host.close();
      await waitForStep(Promise.race([quiescing, closing]), 'the Store to quiesce during shutdown', 25_000);
      expect(await host.accept(async () => ok(undefined))).toMatchObject({ ok: false });
      expect((await readDurable(options, input.questionId)).text).toBe('Original');
      release.resolve();
      expect(await edit).toMatchObject({ ok: true, value: { kind: 'command' } });
      await closing;
      expect(await readDurable(options, input.questionId)).toMatchObject({
        text: 'Edited', operation: { state: 'succeeded' },
      });
    } finally {
      release.resolve();
      await closing;
    }
  }, async (options) => { input = await seed(options); });
}, processTimeout);

test('a hosted TeamFolder change drains a Store edit held after its pending journal write', async () => {
  const replacement = fixture();
  let input: Input;
  try {
    const other = await seed(replacement);
    await withCatalogHost(async (host, options) => {
      const { store, backend } = host.active()!;
      await store.loadDeal(input.dealId, { gaps: false });
      const pending = gate<void>();
      const release = gate<void>();
      const quiescing = noticeQuiesce(store);
      const transact = backend.repo.transaction.bind(backend.repo);
      vi.spyOn(backend.repo, 'transaction').mockImplementation(async (tx) => {
        const receipt = await transact(tx);
        if (tx.writes.some(({ kind, data }) => kind === 'op' && pendingEdit(data as Operation))) {
          pending.resolve();
          await release.promise;
        }
        return receipt;
      });

      // Store work can already be in progress without occupying a public host admission.
      const edit = store.dispatch(EditQuestionField, input);
      const signal = new AbortController().signal;
      const catalog = createCatalogPeer(signal);
      let switching: ReturnType<typeof host.withReply> | undefined;
      try {
        await waitForStep(pending.promise, 'the edit journal write to become pending', 25_000);
        switching = host.withReply<unknown>(async () => {
          const reply = await host.accept(async (runtime) => ok(await catalog(runtime, {
            method: 'catalog.dispatch', payload: { name: 'TeamFolder', input: { folder: replacement.folder } },
          })));
          return reply;
        }, signal);
        await waitForStep(Promise.race([quiescing, switching]), 'the Store to quiesce during folder switch', 25_000);
        expect(store.quiescing).toBe(true);
        expect(options.install.places().sharedPath).toBe(options.folder);
        expect(await readDurable(options, input.questionId)).toMatchObject({
          text: 'Original', operation: { state: 'pending' },
        });
        release.resolve();
        expect(await edit).toMatchObject({ ok: true });
        expect(await switching).toMatchObject({
          result: { ok: true, value: { ok: true, value: { kind: 'action', data: { path: replacement.folder } } } },
          switchResult: ok(undefined),
        });
        expect(host.active()?.folder).toBe(replacement.folder);
        expect(options.install.places().sharedPath).toBe(replacement.folder);
        expect(await readDurable(options, input.questionId)).toMatchObject({
          text: 'Edited', operation: { state: 'succeeded' },
        });
        expect((await readDurable(replacement, other.questionId)).text).toBe('Original');
      } finally {
        release.resolve();
        await Promise.allSettled([edit, switching]);
      }
    }, async (options) => { input = await seed(options); });
  } finally {
    replacement.clean();
  }
}, processTimeout);

function pendingEdit(operation: Operation) {
  return operation.command === 'EditQuestionField' && operation.state === 'pending';
}

function noticeQuiesce(store: Store) {
  const started = gate<void>();
  const quiesce = store.quiesce.bind(store);
  vi.spyOn(store, 'quiesce').mockImplementation(() => {
    started.resolve();
    return quiesce();
  });
  return started.promise;
}

vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
