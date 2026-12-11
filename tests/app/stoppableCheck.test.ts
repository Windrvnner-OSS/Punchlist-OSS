import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// #2009: a check of everything stops with its caller. The deal's check is free at once, it is not recorded as a failed
// check (it did not fail), and the next check runs. A stop during the folder look before the check ends the wait only.
import { expect, it, vi } from 'vitest';
import { CheckEverything } from '../../src/app/actions/checkEverything';
import { ok, resultValue, type Result } from '../../src/domain/result';
import type { CheckSummary } from '../../src/ports';
import { largeDeal, make } from './dealKit';
import { failingAtStop, hungModel, inRequest } from './stopStandIn';

vi.setConfig(processDeadlines('testTimeout'));

const summary: CheckSummary = {
  at: '2026-11-09T16:00:00.000Z', checklistItems: 120, itemsInRound: 120, findingsInRound: 150, toReassess: 0,
  newFindings: 0, sample: null, offerDeep: false, unchecked: { items: 0, findings: 0 },
};
const working = async (): Promise<Result<CheckSummary>> => ok(summary);

async function checkedDeal(stopping?: AbortSignal) {
  const made = make(stopping ? { stopping } : {});
  const dealId = await largeDeal(made);
  return { ...made, dealId };
}

it('a check stopped mid-call frees the deal, records no failed check, and the next check runs', async () => {
  const { store, dealId } = await checkedDeal();
  const hung = hungModel();
  store.services.ai.checkAll = hung.call as never;
  const caller = new AbortController();
  const check = inRequest(caller, () => CheckEverything.run(store, { dealId, deep: true }));
  await expect.poll(() => hung.calls).toBe(1);
  expect(store.get().checks[dealId]?.busy).toBe('deep');
  caller.abort(new Error('The connection closed'));
  expect(await check).toMatchObject({ ok: false, error: { kind: 'failed', message: 'The connection closed' } });
  expect(store.get().checks[dealId]?.busy).toBeUndefined();
  expect(store.get().checks[dealId]?.failedAt ?? null).toBeNull();
  store.services.ai.checkAll = working;
  const rows = resultValue(await store.services.ai.checklist!(dealId));
  expect(rows.length).toBeGreaterThan(0);
  const next = await inRequest(new AbortController(), () => CheckEverything.run(store, { dealId }));
  expect(next).toEqual(ok({ ...summary, standing: rows }));
});

it('a recheck of chosen items stopped mid-call frees the deal', async () => {
  const { store, dealId } = await checkedDeal();
  const hung = hungModel();
  store.services.ai.checkAll = hung.call as never;
  const caller = new AbortController();
  const check = inRequest(caller, () => CheckEverything.run(store, { dealId, items: ['c1', 'c2'] }));
  await expect.poll(() => hung.calls).toBe(1);
  caller.abort(new Error('The connection closed'));
  expect((await check).ok).toBe(false);
  expect(store.get().checks[dealId]?.busy).toBeUndefined();
});

it('a stop during the folder look before the check ends the wait, and the look goes on', async () => {
  const { store, dealId } = await checkedDeal();
  let lookEnded = false;
  let endLook = () => {};
  store.services.docs.freshen = (() => new Promise((done) => {
    endLook = () => {
      lookEnded = true;
      done(ok('same'));
    };
  })) as never;
  const hung = hungModel();
  store.services.ai.checkAll = hung.call as never;
  const caller = new AbortController();
  const check = inRequest(caller, () => CheckEverything.run(store, { dealId }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  caller.abort(new Error('The connection closed'));
  expect((await check).ok).toBe(false);
  expect(hung.calls).toBe(0);
  expect(store.get().checks[dealId]?.busy).toBeUndefined();
  endLook();
  expect(lookEnded).toBe(true);
});

const PROVIDER_FAILURE = 'The model service said 500: internal error';

it('records a provider failure of a check that lands as the caller stops as a failed check', async () => {
  const { store, dealId } = await checkedDeal();
  const failing = failingAtStop(PROVIDER_FAILURE);
  store.services.ai.checkAll = failing.call as never;
  const caller = new AbortController();
  const check = inRequest(caller, () => CheckEverything.run(store, { dealId, deep: true }));
  await expect.poll(() => failing.calls).toBe(1);
  caller.abort(new Error('The connection closed'));
  expect(await check).toMatchObject({ ok: false, error: { kind: 'failed', message: PROVIDER_FAILURE } });
  expect(store.get().checks[dealId]?.busy).toBeUndefined();
  expect(store.get().checks[dealId]?.failedAt).toEqual(expect.any(String));
});

it('records a provider failure of a background check that lands as the host stops as a failed check', async () => {
  const host = new AbortController();
  const { store, dealId } = await checkedDeal(host.signal);
  const failing = failingAtStop(PROVIDER_FAILURE);
  store.services.ai.checkAll = failing.call as never;
  const check = store.detached(() => store.checkEverything(dealId, true));
  await expect.poll(() => failing.calls).toBe(1);
  host.abort(new Error('The host is stopping'));
  await check;
  expect(store.get().checks[dealId]?.failedAt).toEqual(expect.any(String));
});

it('records no failed check for a background check the host stop cuts', async () => {
  const host = new AbortController();
  const { store, dealId } = await checkedDeal(host.signal);
  const hung = hungModel();
  store.services.ai.checkAll = hung.call as never;
  const check = store.detached(() => store.checkEverything(dealId, true));
  await expect.poll(() => hung.calls).toBe(1);
  host.abort(new Error('The host is stopping'));
  await check;
  expect(store.get().checks[dealId]?.failedAt ?? null).toBeNull();
});
