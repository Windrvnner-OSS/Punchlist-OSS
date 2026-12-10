// @vitest-environment node
import { expectOk } from '../expectOk';
import { afterEach, expect, test } from 'vitest';
import { StandInService } from '../../src/backend/service';
import { tokenHolder } from '../../src/backend/signInToken';
import { ok, resultValue } from '../../src/domain/result';
import { hostModelOptions } from '../../src/host/hostModel';
import { CreateDeal } from '../../src/app/commands/deals';
import { hostSignIn } from '../../src/host/hostSignIn';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { fixture, processTimeout, seed, waitedTestTimeout } from './hostLifecycleHarness';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0)) await clean();
}, processTimeout);

/** A provider like North's: even listing models needs the signed-in key, so a host with no key cannot ask. */
function northStandIn(holder: { get(): Promise<string> }) {
  const service = new StandInService(() => '', 'Test user');
  const models = service.models.bind(service);
  service.models = async () => {
    await holder.get();
    return models();
  };
  const whoami = service.whoami.bind(service);
  service.whoami = async () => {
    await holder.get();
    return whoami();
  };
  return service;
}

// A slow disk (Windows flushes of up to 1.9 s, #131) can hold the host's sign-in past a short wait, so it gets the
// shared deadline; the tests' own deadline is above it.
const READY_WAIT_MS = processTimeout;

async function waitFor(check: () => boolean, ms = READY_WAIT_MS) {
  for (const start = Date.now(); !check() && Date.now() - start < ms;) await new Promise((r) => setTimeout(r, 25));
  return check();
}

test('a host with a saved folder and nobody signed in starts, and a sign-in brings the models', async () => {
  const options = fixture();
  await seed(options);
  const holder = tokenHolder({ waitMs: 0 });
  const signin = hostSignIn({ holder, validate: async () => ok(undefined) });
  const host = resultValue(await startHost({
    install: options.install,
    backendOptions: (sharedPath, person) => ({
      ...options.backendOptions(sharedPath), person, ...hostModelOptions(holder, undefined, northStandIn(holder)),
    }),
    storeServices: hostServices,
    signin,
  }));
  cleanups.push(() => host.close());
  const store = (host.active() as NonNullable<ReturnType<typeof host.active>>).store;
  expect(store.get().models).toEqual([]);
  resultValue(await signin.paste('a-key'));
  expect(await waitFor(() => store.get().models.length > 0)).toBe(true);
}, waitedTestTimeout);

test('a write is refused before sign-in and while the session reloads, then goes through', async () => {
  const options = fixture();
  await seed(options);
  const holder = tokenHolder({ waitMs: 0 });
  const signin = hostSignIn({ holder, validate: async () => ok(undefined) });
  const service = northStandIn(holder);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const models = service.models.bind(service);
  service.models = async () => {
    await held;
    return models();
  };
  const host = resultValue(await startHost({
    install: options.install,
    backendOptions: (sharedPath, person) => ({
      ...options.backendOptions(sharedPath), person, ...hostModelOptions(holder, undefined, service),
    }),
    storeServices: hostServices,
    signin,
  }));
  cleanups.push(() => host.close());
  const store = (host.active() as NonNullable<ReturnType<typeof host.active>>).store;
  const create = () => store.dispatch(CreateDeal, { name: 'Proseware', folders: [] }, { quiet: true });
  expect((await create()).ok).toBe(false);
  resultValue(await signin.paste('a-key'));
  expect(await waitFor(() => store.get().signin?.out === false)).toBe(true);
  expect(store.get().models).toEqual([]);
  expect((await create()).ok).toBe(false);                      // signed in, but the session has not loaded yet
  release();
  expect(await waitFor(() => store.get().models.length > 0 && store.readOnly() === null)).toBe(true);
  expectOk(await create());
}, waitedTestTimeout);

test('a saved sign-in being renewed counts as signed in for the session load, so it waits for the renewal', () => {
  const holder = tokenHolder({ waitMs: 0 });
  const options = hostModelOptions(holder, undefined, new StandInService());
  expect(options.signedInNow()).toBe(false);
  holder.expectRenewal(true);
  expect(options.signedInNow()).toBe(true);
});

test('listing models for the session waits for a saved sign-in\'s renewal instead of failing as signed out', async () => {
  const holder = tokenHolder({ waitMs: 0 });
  holder.expectRenewal(true);
  const service = new StandInService(() => '', 'Test user');
  const models = service.models.bind(service);
  service.models = async () => { await holder.get(); return models(); };
  const listing = hostModelOptions(holder, undefined, service).service.models();
  const early = await Promise.race([listing.then(() => 'listed'), new Promise((r) => setTimeout(() => r('waiting'), 30))]);
  expect(early).toBe('waiting');
  holder.set('renewed', { kind: 'apiKey', renewed: true });
  expect((await listing).models.length).toBeGreaterThan(0);
});
