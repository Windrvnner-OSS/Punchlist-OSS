// @vitest-environment node
// #2009: a guarded workflow that reaches the model (draft all) runs under the stop scope of the request that
// confirms it, not of the request that previewed it. A request scope is the caller's connection joined with the host
// closing, as `scopedAccept` (src/host/lifecycle.ts) builds it.
import { expectOk } from '../expectOk';
import { expect, it } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { confirmationRegistry, stoppableReceipts } from '../../src/app/actionConfirmation';
import { CreateQuestion } from '../../src/app/commands/questions';
import { currentStopSignal, tokenHolder } from '../../src/backend/signInToken';
import { fail, ok, resultValue } from '../../src/domain/result';
import { deferred } from '../fixtures/deferred';
import { emptyDeal, make } from './dealKit';

async function draftingDeal() {
  const calls = deferred<AbortSignal | undefined>();
  const made = make({
    ai: {
      // a model call that waits for the stop it runs under, as a held call on a real connector does
      draft: async () => {
        const stop = currentStopSignal();
        calls.resolve(stop);
        await new Promise<void>((done) => stop?.addEventListener('abort', () => done(), { once: true }));
        return fail({ kind: 'failed', message: 'The draft stopped' });
      },
    },
  });
  const dealId = await emptyDeal(made);
  resultValue(await made.store.dispatch(CreateQuestion, { dealId, text: 'Provide the lease' }));
  const holder = tokenHolder({ waitMs: 0, token: 'k' });
  const host = new AbortController();
  const connections = { first: new AbortController(), second: new AbortController() };
  const inRequest = <T,>(connection: AbortController, run: () => Promise<T>) =>
    holder.withRequest(AbortSignal.any([connection.signal, host.signal]), run);
  const peer = createCatalogSession(made.store);
  const preview = await inRequest(connections.first, () => peer.dispatch({ name: 'DraftAll', input: { dealId } }));
  const value = resultValue(preview);
  if (value.kind !== 'confirmation') throw new Error('Expected a confirmation');
  const confirm = () => inRequest(connections.second, () => peer.confirm(value.receipt, { kind: 'approve' }));
  return { calls, connections, host, confirm };
}

it('stops a draft all confirmed on a second connection when it closes, not when the first does', async () => {
  const { calls, connections, confirm } = await draftingDeal();
  const confirmed = confirm();
  const stop = (await calls.promise)!;
  connections.first.abort();
  expect(stop.aborted).toBe(false);
  connections.second.abort();
  expect(stop.aborted).toBe(true);
  expectOk(await confirmed);
});

it('stops a confirmed draft all when the host starts to close', async () => {
  const { calls, connections, host, confirm } = await draftingDeal();
  const confirmed = confirm();
  const stop = (await calls.promise)!;
  host.abort();
  expect(stop.aborted).toBe(true);
  expect(connections.second.signal.aborted).toBe(false);
  await confirmed;
});


it('runs a receipt a stoppable registry publishes under the confirming request, others with no stop', async () => {
  const seen: (AbortSignal | undefined)[] = [];
  const perform = async () => {
    seen.push(currentStopSignal());
    return ok({ kind: 'canceled' as const });
  };
  const registry = confirmationRegistry();
  const holder = tokenHolder({ waitMs: 0, token: 'k' });
  const connection = new AbortController();
  for (const guarded of [stoppableReceipts(registry), registry]) {
    const published = resultValue(guarded.publish('approve', [], perform));
    await holder.withRequest(connection.signal, () => registry.confirm(published.receipt, { kind: 'approve' }));
  }
  expect(seen).toEqual([connection.signal, undefined]);
});
