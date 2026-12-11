import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// #2009: previewing and retrying the unresolved points stop with their caller, from the request's own stop and not a
// signal passed down. The phrasing run is shared by callers, so a stop ends only the caller's own wait.
import { expect, it, vi } from 'vitest';
import { PreviewUnresolved, RetryUnresolved } from '../../src/app/actions/unresolved';
import { readFailures } from '../../src/app/failureLog';
import { ok, resultValue } from '../../src/domain/result';
import type { AiService } from '../../src/ports';
import { MemoryFailures } from '../adapters/failures';
import { deferred } from '../fixtures/deferred';
import { largeDeal, make } from './dealKit';
import { failingAtStop, hungModel, inRequest } from './stopStandIn';

vi.setConfig(processDeadlines('testTimeout'));

const phrased = (what: string) => `Please provide the evidence for this point: ${what}`;

async function unresolvedDeal() {
  const made = make();
  const dealId = await largeDeal(made);
  const phrase = vi.fn<NonNullable<AiService['phrase']>>(
    async ({ items }) => ok(items.map(({ what }) => phrased(what))));
  made.store.services.ai.phrase = phrase;
  made.store.services.ai.askedAlready = async () => ok(null);
  return { ...made, dealId, phrase };
}

it('ends a preview stuck in its search when the caller stops, logs no failure and previews again', async () => {
  const { store, dealId } = await unresolvedDeal();
  const hung = hungModel();
  store.services.ai.askedAlready = hung.call as never;
  store.services.failures = new MemoryFailures();
  const caller = new AbortController();
  const stopped = inRequest(caller, () => PreviewUnresolved.run(store, { dealId }));
  await vi.waitFor(() => expect(hung.calls).toBeGreaterThan(0));
  caller.abort(new Error('The connection closed'));
  expect(await stopped).toMatchObject({ ok: false, error: { message: 'The connection closed' } });
  expect(readFailures(store.services.failures)).toEqual([]);
  store.services.ai.askedAlready = async () => ok(null);
  expect(resultValue(await PreviewUnresolved.run(store, { dealId })).points.length).toBeGreaterThan(100);
});

it('logs a search\'s provider failure that lands as the caller stops', async () => {
  const { store, dealId } = await unresolvedDeal();
  const failing = failingAtStop('The model service said 500: internal error');
  store.services.ai.askedAlready = failing.call as never;
  store.services.failures = new MemoryFailures();
  const caller = new AbortController();
  const stopped = inRequest(caller, () => PreviewUnresolved.run(store, { dealId }));
  await vi.waitFor(() => expect(failing.calls).toBeGreaterThan(0));
  caller.abort(new Error('The connection closed'));
  expect((await stopped).ok).toBe(false);
  const failures = readFailures(store.services.failures);
  expect(failures).toHaveLength(failing.calls);
  expect(failures[0]).toMatchObject({ what: 'asked', cause: 'The model service said 500: internal error' });
});

it('ends a preview stuck in phrasing when the caller stops, and keeps no unfinished phrasing', async () => {
  const { store, dealId } = await unresolvedDeal();
  const hung = hungModel();
  store.services.ai.phrase = hung.call as never;
  const caller = new AbortController();
  const stopped = inRequest(caller, () => PreviewUnresolved.run(store, { dealId }));
  await vi.waitFor(() => expect(hung.calls).toBe(1));
  // the phrasing run belongs to its only caller, so it ends with that caller's stop
  caller.abort(new Error('The connection closed'));
  expect((await stopped).ok).toBe(false);
  expect(hung.stopped?.aborted).toBe(true);
});

it('lets a second caller joined to the phrasing run finish when the first caller stops', async () => {
  const { store, dealId, phrase } = await unresolvedDeal();
  const answer = deferred<void>();
  phrase.mockImplementation(async ({ items }) => {
    await answer.promise;
    return ok(items.map(({ what }) => phrased(what)));
  });
  const first = new AbortController();
  const second = new AbortController();
  const firstRun = inRequest(first, () => PreviewUnresolved.run(store, { dealId }));
  await vi.waitFor(() => expect(phrase).toHaveBeenCalledTimes(1));
  const secondRun = inRequest(second, () => PreviewUnresolved.run(store, { dealId }));
  first.abort(new Error('The connection closed'));
  expect((await firstRun).ok).toBe(false);
  answer.resolve();
  expect(resultValue(await secondRun).points.length).toBeGreaterThan(100);
  expect(phrase).toHaveBeenCalledTimes(1);
});

it('ends a retry stuck in its search when the caller stops', async () => {
  const { store, dealId } = await unresolvedDeal();
  const preview = resultValue(await PreviewUnresolved.run(store, { dealId }));
  const hung = hungModel();
  store.services.ai.askedAlready = hung.call as never;
  const points = preview.points.slice(0, 3).map(({ key, text }) => ({ key, text }));
  const caller = new AbortController();
  const stopped = inRequest(caller, () => RetryUnresolved.run(store, { dealId, points, keys: [points[0].key] }));
  await vi.waitFor(() => expect(hung.calls).toBeGreaterThan(0));
  caller.abort(new Error('The connection closed'));
  expect(await stopped).toMatchObject({ ok: false, error: { message: 'The connection closed' } });
});
