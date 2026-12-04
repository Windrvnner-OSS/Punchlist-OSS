import { expect, it } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { mockFirstPass } from '../../src/adapters/mocks';
import { ask, convKey, retry, type Scope } from '../../src/app/conversations';
import { fail, ok, resultValue } from '../../src/domain/result';
import type { AiService } from '../../src/ports';
import { disk } from '../adapters/memRepo';
import { gate } from '../fixtures/gate';
import { deal, make } from './conversationsKit';

it('asks, shows pending, then the answer; the thread is saved locally and survives a restart', async () => {
  const local = new MemoryLocal();
  const kv = disk();
  const { store, repo } = make({ kv, local });
  const dealId = await deal(store);
  resultValue(await mockFirstPass(repo, dealId, 'Project Datum'));
  for (const row of resultValue(await repo.list('finding', dealId))) {
    await store['reloadRecord']('finding', row.id);
  }
  const scope: Scope = { kind: 'deal', dealId };
  const pending = new Promise<void>((resolve) => {
    const off = store.subscribe((state) => {
      if (state.threads[convKey(scope)]?.[1]?.state !== 'pending') return;
      off();
      resolve();
    });
  });
  const p = ask(store, scope, 'What are the three biggest issues?');
  await pending;
  expect(store.get().threads[convKey(scope)].map((m) => m.state)).toEqual(['done', 'pending']);
  await p;
  const th = store.get().threads[convKey(scope)];
  expect(th[1].state).toBe('done');
  expect(th[1].text).toMatch(/\{[^|]+\|f_/);
  const { store: s2 } = make({ kv, local });
  await s2.boot();
  expect(s2.get().threads[convKey(scope)].length).toBe(2);
});

it('a late answer is applied only to the message it was asked for; a failed one can be retried', async () => {
  let calls = 0;
  const started = gate<void>();
  const held = gate<void>();
  const ai: Partial<AiService> = {
    answer: async () => {
      if (++calls !== 1) return fail({ kind: 'failed', message: 'x' });
      started.resolve();
      await held.promise;
      return ok({ text: 'LATE', sources: [] });
    },
  };
  const { store } = make({ ai });
  const dealId = await deal(store);
  const scope: Scope = { kind: 'deal', dealId };
  const p1 = ask(store, scope, 'first');
  await started.promise;
  // the person clears the thread while the first answer is in flight
  store.setThread(convKey(scope), []);
  held.resolve();
  await p1;
  expect(store.get().threads[convKey(scope)]).toEqual([]);
  await ask(store, scope, 'second');
  const failed = store.get().threads[convKey(scope)][1];
  expect(failed.state).toBe('failed');
  (store.services.ai as any).answer = async () => ok({ text: 'now fine', sources: [] });
  await retry(store, scope, failed.id);
  expect(store.get().threads[convKey(scope)][1]).toMatchObject({ state: 'done', text: 'now fine' });
});
