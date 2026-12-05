// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { mockAi } from '../../src/adapters/mocks';
import { capabilities } from '../../src/app/capabilities';
import { ok, fail } from '../../src/domain/result';
import type { Services } from '../../src/ports';
import { deal, make } from './importKit';

const aiOffered = {
  checklist: true,
  phrase: true,
  checkAll: true,
  memo: true,
  issuesList: true,
  addresses: true,
  layout: true,
  research: true,
  stop: true,
  reword: true,
  sameMeaning: true,
};
const demoOffered = { ...aiOffered, qaLogs: false, signin: false, place: false };
const optionalPorts = ['qaLogs', 'signin', 'place'] as const;

const notUsed = async () => fail({ kind: 'failed', message: 'Unexpected call while reading capability state' });
const ports = {
  qaLogs: { stamp: notUsed, read: notUsed, save: notUsed, create: notUsed },
  signin: { status: notUsed, signIn: notUsed, paste: notUsed },
  place: { get: notUsed, pick: notUsed, use: notUsed },
} satisfies Pick<Services, typeof optionalPorts[number]>;

it('publishes the mock model capabilities in Store state and leaves absent ports off', () => {
  const { store } = make();
  expect(store.get()).not.toHaveProperty('dealCapabilities');
  expect(store.get().can).toEqual(demoOffered);
});

const aiMethods = Object.keys(aiOffered) as (keyof typeof aiOffered)[];

it.each(aiMethods)('turns only %s off when its method is absent', (method) => {
  const ai = mockAi();
  delete ai[method];
  expect(capabilities({ ai })).toEqual({ ...demoOffered, [method]: false });
});

it.each(['layout', 'reword', 'sameMeaning'] as const)('publishes %s when installed after boot', async (method) => {
  const { store } = make();
  const service = store.services.ai[method];
  delete store.services.ai[method];
  await store.boot();
  const before = store.get().can;
  expect(before[method]).toBe(false);
  const notify = vi.fn();
  store.subscribe(notify);

  Object.assign(store.services.ai, { [method]: service });

  expect(store.get().can[method]).toBe(true);
  expect(notify).toHaveBeenCalledExactlyOnceWith(store.get());
  expect(before[method]).toBe(false);
  expect(Object.getOwnPropertyDescriptor(store.get().can, method)).toMatchObject({ value: true });
});

it.each(['checkAll', 'checklist'] as const)('publishes %s being added and deleted after boot', async (method) => {
  const { store } = make();
  const service = store.services.ai[method];
  delete store.services.ai[method];
  await store.boot();
  expect(store.get().can[method]).toBe(false);
  const notify = vi.fn();
  store.subscribe(notify);

  Object.assign(store.services.ai, { [method]: service });

  expect(store.get().can[method]).toBe(true);
  expect(notify).toHaveBeenCalledExactlyOnceWith(store.get());

  notify.mockClear();
  delete store.services.ai[method];
  expect(store.get().can[method]).toBe(false);
  expect(notify).toHaveBeenCalledExactlyOnceWith(store.get());
});

it.each(optionalPorts)('publishes the %s port appearing and disappearing after boot', async (port) => {
  const { store } = make();
  await store.boot();
  const before = store.get().can;
  expect(before[port]).toBe(false);
  const notify = vi.fn();
  store.subscribe(notify);

  Object.assign(store.services, { [port]: ports[port] });

  expect(store.get().can[port]).toBe(true);
  expect(notify).toHaveBeenCalledExactlyOnceWith(store.get());
  expect(before[port]).toBe(false);
  expect(Object.getOwnPropertyDescriptor(store.get().can, port)).toMatchObject({ value: true });

  notify.mockClear();
  delete store.services[port];
  expect(store.get().can[port]).toBe(false);
  expect(notify).toHaveBeenCalledExactlyOnceWith(store.get());
});

it('loads the deal and only refreshes checklist rows where the service is available', async () => {
  const { store } = make();
  const dealId = await deal(store);
  const load = vi.spyOn(store, 'loadDeal').mockResolvedValue(undefined);
  const checklist = vi.fn(async () => ok([]));
  store.services.ai.checklist = checklist;
  await store.loadDealWithChecklist(dealId);
  expect(load).toHaveBeenCalledExactlyOnceWith(dealId);
  expect(checklist).toHaveBeenCalledExactlyOnceWith(dealId);
  expect(store.get().checklists[dealId]).toEqual([]);
  delete store.services.ai.checklist;
  await store.loadDealWithChecklist('Project Larch');
  expect(load).toHaveBeenLastCalledWith('Project Larch');
  expect(checklist).toHaveBeenCalledExactlyOnceWith(dealId);
  expect(store.get().checklists).toEqual({ [dealId]: [] });
});
