import { deferred } from '../fixtures/deferred';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

import { STALE_MS } from '../../src/app/store';
import { composeBackend } from '../../src/backend/compose';
import { resultValue } from '../../src/domain/result';
import {
  base, buildFixture, cleanFixture, fixture, fixtureCall, processHost, processTimeout, seed,
} from './hostLifecycleHarness';
import { callerView, expectPublicRefusal, reopenPortfolio, socketView } from './hostEchoHarness';
import { seedPortfolio } from './hostLifecyclePortfolio';
import { exchange } from '../fixtures/portfolioConflicts';
import type { ViewEffect, ViewSnapshot } from '../../src/app/hostChanges';
import type { Question } from '../../src/domain/model';
import { connectHostView } from '../../src/shell/hostBridge';
import { projectHostView } from '../../src/app/hostView';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createHostChanges } from '../../src/app/hostChanges';
import { initialState } from '../../src/app/state';
import { createPrivateViewPeer } from '../../src/host/privateView';
import type { FolderRuntime } from '../../src/host/runtime';
import type { PrivateViewFrame } from '../../src/shell/bridge';

it('holds only a current snapshot and ordered effects while a private view send is blocked', async () => {
  let state = initialState();
  let notify = (_state: typeof state) => {};
  const view = createHostChanges({
    get: () => state,
    subscribe: (listen) => {
      notify = listen;
      return () => {};
    },
    onRenamed: () => () => {},
  }, 'host');
  const runtime = { ...view } as unknown as FolderRuntime;
  const frames: PrivateViewFrame[] = [];
  const release = deferred<void>();
  const drained = deferred<void>();
  const connection = new AbortController();
  const peer = createPrivateViewPeer({
    active: () => runtime,
    signal: connection.signal,
    disconnect: () => connection.abort(),
    send: (frame) => {
      frames.push(frame);
      if (frames.length === 1) return release.promise;
      drained.resolve();
      return Promise.resolve();
    },
  });
  peer.request('request', { action: 'attachView', subscriptionId: 'window' });
  for (let step = 1; step <= 4; step++) {
    state = { ...state, activity: { ...state.activity, researching: { chat: { steps: [], ms: step } } } };
    notify(state);
  }
  expect(frames).toHaveLength(1);
  release.resolve();
  await drained.promise;
  expect(frames[1]).toMatchObject({
    topic: 'window',
    payload: {
      kind: 'snapshot',
      snapshot: { revision: 4 },
      events: [1, 2, 3, 4].map((ms) => ({ kind: 'progress', value: { ms } })),
    },
  });
  connection.abort();
  view.dispose();
}, processTimeout);

it('installs the snapshot before notifying once and delivering buffered progress in order', async () => {
  const state = initialState();
  const response = deferred<unknown>();
  const install = deferred<void>();
  const ready = deferred<void>();
  const observed: string[] = [];
  let receive = (_event: unknown) => {};
  const client = connectHostView({
    request: () => response.promise,
    receive: (_id, listener) => {
      receive = listener;
      return () => {};
    },
    onLoss: () => () => {},
  }, {
    beforeInstall: () => install.promise,
    changed: (replica) => observed.push(`view ${replica.snapshot.revision}`),
    effect: (event) => {
      if (event.kind === 'progress' && event.value && 'ms' in event.value) observed.push(`ms ${event.value.ms}`);
      if (observed.length === 3) ready.resolve();
    },
    failed: ready.reject,
  });
  response.resolve({ ok: true, value: { version: 1, epoch: 'host', revision: 0, view: projectHostView(state) } });
  for (const from of [0, 1]) {
    const value = { steps: [], ms: from + 1 };
    receive({
      kind: 'change',
      change: {
        version: 1, epoch: 'host', from, to: from + 1,
        buckets: { researching: { upserts: { chat: value }, deletes: [] } },
        status: {},
        events: [{ kind: 'progress', bucket: 'researching', id: 'chat', value }],
      },
    });
  }
  expect(observed).toEqual([]);
  install.resolve();
  await ready.promise;
  expect(observed).toEqual(['view 2', 'ms 1', 'ms 2']);
  client.close();
}, processTimeout);

beforeAll(() => buildFixture(), processTimeout);
afterAll(() => cleanFixture());

async function portfolio() {
  const options = fixture();
  const other = fixture();
  const input = await seed(options);
  const office = composeBackend(options.backendOptions(options.folder));
  const home = composeBackend(other.backendOptions(other.folder));
  try {
    const seeded = await seedPortfolio(
      office, home, options.folder, other.folder, input.dealId, input.questionId,
      new Date(base - STALE_MS).toISOString(),
    );
    await office.close();
    return { options, other, input, home, seeded };
  } catch (error) {
    await Promise.all([office.close(), home.close()]);
    throw error;
  }
}

type EchoHost = Awaited<ReturnType<typeof processHost>>;
type Caller = ReturnType<typeof callerView>;
type SocketClient = ReturnType<typeof socketView>;

async function converged(host: EchoHost, caller: Caller, socket: SocketClient) {
  const expected = await fixtureCall(host, 'host view') as ViewSnapshot;
  expect(await caller.revision(expected.revision)).toEqual(expected);
  expect(await socket.revision(expected.revision)).toEqual(expected);
  return expected;
}

async function checkPublicIsolation(host: EchoHost, options: ReturnType<typeof fixture>) {
  const subscribers = await fixtureCall(host, 'view subscriptions');
  expect(subscribers).toBe(2);
  expect(await expectPublicRefusal(options)).toBe(host.hello.epoch);
  expect(await fixtureCall(host, 'view subscriptions')).toBe(subscribers);
}

async function checkConflict(host: EchoHost, snapshot: ViewSnapshot, id: string) {
  const store = await fixtureCall(host, 'snapshot') as { conflicts: ViewSnapshot['view']['buckets']['conflicts'] };
  const alternatives = store.conflicts[id].versions;
  expect(alternatives).toHaveLength(2);
  for (const { raw, by, from, at } of alternatives) {
    expect(raw).toMatchObject({ id });
    expect(by).not.toBe('');
    expect(from).not.toBe('');
    expect(at).not.toBe('');
  }
  expect(snapshot.view.buckets.conflicts[id].versions).toEqual(alternatives);
}

async function remoteQuestion(seededPortfolio: Awaited<ReturnType<typeof portfolio>>, record: Question) {
  const { home, other, options } = seededPortfolio;
  resultValue(await home.repo.sync!());
  const loaded = resultValue(await home.repo.get('question', record.id))!;
  const data = { ...loaded.envelope.data as Question, text: 'Edited on the other PC' };
  resultValue(await home.repo.transaction({
    writes: [{ kind: 'question', id: record.id, data, expectedRev: loaded.rev }],
  }));
  exchange(other.folder, options.folder);
  return data.text;
}

it('both clients see peer and local commit, failed write, delete, journal, conversation and Undo', async () => {
  const started = performance.now();
  const seededPortfolio = await portfolio();
  const { options, input, home, seeded } = seededPortfolio;
  try {
    const host = await processHost(options);
    const socket = socketView(host);
    let durable: ViewSnapshot;
    try {
      await fixtureCall(host, 'load', input.dealId);
      const initial = await fixtureCall(host, 'host view') as ViewSnapshot;
      const questions = initial.view.buckets.questions;
      const editable = Object.values(questions).find((question) => question.n === 102)!;
      const peerQuestion = Object.values(questions).find((question) => question.n === 103)!;
      await fixtureCall(host, 'audit', editable.id);
      const caller = callerView(host);
      await caller.attach();
      const before = await converged(host, caller, socket);
      const socketBefore = socket.get()!;
      expect(Object.keys(questions)).toHaveLength(2376);
      expect(Object.keys(before.view.buckets.findings)).toHaveLength(120);
      expect(Object.keys(before.view.buckets.conflicts)).toHaveLength(101);
      expect(before.view.buckets.ops[seeded.operation.id].state).toBe('interrupted');
      expect(before.view.buckets.questions[seeded.last.id].text).toBe(seeded.last.text);
      expect(before.view.buckets.findings[seeded.lastFinding.id].sources).toEqual(seeded.lastFinding.sources);
      await checkPublicIsolation(host, options);
      await checkConflict(host, before, input.questionId);
      const edit = { ...input, questionId: editable.id, value: 'Edited by the caller' };
      const firstEdit = await caller.edit(edit) as { opId: string };
      const saved = await converged(host, caller, socket);
      await expectEditEffects(caller, firstEdit.opId);
      expect(saved.view.buckets.questions[editable.id].text).toBe(edit.value);
      expect(await caller.identities(editable.id)).toBe(2375);
      expectUnchangedQuestions(socketBefore, socket.get()!, editable.id);
      await host.command('arm', 'refuse');
      await host.command('edit', { ...edit, value: 'Refused text' });
      expect(await host.control.next('fixture result')).toMatchObject({ ok: false });
      const refused = await converged(host, caller, socket);
      expect(refused.view.buckets.questions[editable.id].text).toBe(edit.value);
      expect(Object.values(refused.view.buckets.ops).some((op) => op.state === 'failed')).toBe(true);
      expect(await deleteAndRestore(host, caller, socket, edit, peerQuestion.id)).toBe(edit.value);
      await caller.edit({ ...edit, value: 'Edited again' });
      await host.command('undo', firstEdit.opId);
      expect(await host.control.next('fixture result')).toMatchObject({ ok: false });
      expect(await remoteQuestion(seededPortfolio, peerQuestion)).toBe('Edited on the other PC');
      await fixtureCall(host, 'sync');
      const synced = await converged(host, caller, socket);
      expect(synced.view.buckets.questions[peerQuestion.id].text).toBe('Edited on the other PC');
      durable = await exerciseConversationAndSwitch(host, caller, socket, options, input.dealId);
    } finally {
      socket.close();
      await host.close();
    }
    await reopenPortfolio(options, input.dealId, durable);
  } finally {
    await home.close();
    process.stdout.write(`Portfolio host echo: ${Math.round(performance.now() - started)} ms\n`);
  }
}, processTimeout);

async function expectEditEffects(caller: Caller, opId: string) {
  const effects = await caller.effects() as ViewEffect[];
  expect(effects.filter((effect) => effect.kind === 'operation' && effect.id === opId)).toEqual([
    { kind: 'operation', id: opId, state: 'pending' },
    { kind: 'operation', id: opId, state: 'succeeded' },
  ]);
}

function expectUnchangedQuestions(before: ViewSnapshot, after: ViewSnapshot, editedId: string) {
  for (const [id, question] of Object.entries(before.view.buckets.questions)) {
    if (id !== editedId) expect(after.view.buckets.questions[id] === question, id).toBe(true);
  }
}

async function deleteAndRestore(host: EchoHost, caller: Caller, socket: SocketClient, edit: {
  dealId: string; questionId: string;
}, otherQuestion: string) {
  const before = socket.get()!;
  const attaches = socket.attachCount();
  socket.dropDelete(edit.questionId);
  const { opId } = await caller.delete(edit);
  const deleted = await fixtureCall(host, 'host view') as ViewSnapshot;
  const healthy = await caller.revision(deleted.revision);
  expect(healthy).toEqual(deleted);
  expect(healthy.view.buckets.questions[edit.questionId]).toBeUndefined();
  expect(healthy.view.buckets.tombstones[edit.questionId]?.id).toBe(edit.questionId);
  expect(healthy.view.buckets.ops[opId].state).toBe('succeeded');
  expect(await caller.notices()).toEqual([{ label: 'Undo', opId }]);

  // #1739: An independent publication exposes the missing revision before any Undo can hide the deletion.
  await fixtureCall(host, 'audit', otherQuestion);
  const repaired = await converged(host, caller, socket);
  expect(socket.attachCount()).toBe(attaches + 1);
  expectUnchangedQuestions(before, socket.get()!, edit.questionId);
  expect(repaired.view.buckets.questions[edit.questionId]).toBeUndefined();
  expect(repaired.view.buckets.tombstones[edit.questionId]?.id).toBe(edit.questionId);
  expect(repaired.view.buckets.ops).toEqual(deleted.view.buckets.ops);

  await fixtureCall(host, 'undo', opId);
  const recovered = await converged(host, caller, socket);
  expect(recovered.view.buckets.tombstones[edit.questionId]).toBeUndefined();
  expect(recovered.view.buckets.ops[opId].undoneBy).toBeDefined();
  await host.command('undo', opId);
  expect(await host.control.next('fixture result')).toMatchObject({ ok: false });
  return recovered.view.buckets.questions[edit.questionId].text;
}

async function exerciseConversationAndSwitch(
  host: EchoHost, caller: Caller, socket: SocketClient, options: ReturnType<typeof fixture>, dealId: string,
) {
  await fixtureCall(host, 'seed echo thread', dealId);
  const threaded = await converged(host, caller, socket);
  expect(Object.values(threaded.view.buckets.threads).flat()).toEqual(expect.arrayContaining([
    expect.objectContaining({ text: 'Exact conversation response', state: 'done' }),
  ]));
  const next = path.join(options.home, 'other folder');
  mkdirSync(next);
  await fixtureCall(host, 'switch', next);
  const expected = await fixtureCall(host, 'host view') as ViewSnapshot;
  expect(expected.epoch).not.toBe(threaded.epoch);
  expect(await caller.epoch(expected.epoch)).toEqual(expected);
  expect(await socket.epoch(expected.epoch)).toEqual(expected);
  expect(await expectPublicRefusal(options)).toBe(host.hello.epoch);
  return threaded;
}

it.each(['update', 'terminal'] as const)('retires the private channel when a %s send rejects', async (kind) => {
  let state = initialState();
  let publish = (_state: typeof state) => {};
  const view = createHostChanges({
    get: () => state,
    subscribe: (listener) => {
      publish = listener;
      return () => {};
    },
    onRenamed: () => () => {},
  }, 'host');
  const runtime = { ...view } as unknown as FolderRuntime;
  const disconnected = deferred<void>();
  const controller = new AbortController();
  const sent: PrivateViewFrame[] = [];
  const peer = createPrivateViewPeer({
    active: () => runtime,
    signal: controller.signal,
    async send(frame) {
      sent.push(frame);
      if (frame.kind === 'event') throw new Error('Fixture send refused');
    },
    disconnect() {
      controller.abort();
      disconnected.resolve();
    },
  });
  try {
    peer.request('attach', { action: 'attachView', subscriptionId: 'window' });
    if (kind === 'terminal') peer.runtimeChanged({ ...runtime });
    else {
      state = { ...state, net: { down: true } };
      publish(state);
    }
    await disconnected.promise;
    peer.request('late', { action: 'attachView', subscriptionId: 'window-2' });
    state = { ...state, net: { down: false } };
    publish(state);
    expect(view.snapshot().revision).toBe(kind === 'update' ? 2 : 0);
    expect(sent).toHaveLength(2);
  } finally {
    controller.abort();
    view.dispose();
  }
}, processTimeout);

it('preserves the last good replica when a gap reattachment fails and fences retired callbacks', async () => {
  const snapshot: ViewSnapshot = {
    version: 1, epoch: 'first', revision: 1, view: projectHostView(initialState()),
  };
  const ready = deferred<void>();
  const failed = deferred<unknown>();
  const attempts: ((event: unknown) => void)[] = [];
  const actions: string[] = [];
  const client = connectHostView({
    async request({ action }) {
      actions.push(action);
      return actions.length === 1 ? { ok: true, value: snapshot } : { ok: false, error: { message: 'Unavailable' } };
    },
    receive(_id, callback) {
      attempts.push(callback);
      return () => {};
    },
    onLoss: () => () => {},
  }, {
    changed: () => ready.resolve(),
    effect: () => { throw new Error('A retired effect was delivered'); },
    failed: failed.resolve,
  });
  await ready.promise;
  attempts[0]({
    kind: 'change', change: { version: 1, epoch: 'first', from: 2, to: 3, events: [], buckets: {}, status: {} },
  });
  await failed.promise;
  attempts[0]({
    kind: 'change',
    change: {
      version: 1, epoch: 'first', from: 1, to: 2, buckets: {}, status: {},
      events: [{ kind: 'renamed', ids: { old: 'new' } }],
    },
  });
  expect(client.get()?.snapshot).toBe(snapshot);
  expect(actions.filter((action) => action === 'attachView')).toHaveLength(2);
  client.close();
}, processTimeout);

it('isolates rejection of a retired send from a second subscription on the peer', async () => {
  const state = initialState();
  const view = createHostChanges({
    get: () => state,
    subscribe: () => () => {},
    onRenamed: () => () => {},
  }, 'host');
  const controller = new AbortController();
  const rejected = deferred<void>();
  const sent: PrivateViewFrame[] = [];
  const peer = createPrivateViewPeer({
    active: () => view as unknown as FolderRuntime,
    signal: controller.signal,
    async send(frame) {
      if (frame.kind === 'response' && frame.id === 'first') return rejected.promise;
      sent.push(frame);
    },
    disconnect: () => controller.abort(),
  });
  try {
    peer.request('first', { action: 'attachView', subscriptionId: 'one' });
    peer.request('second', { action: 'attachView', subscriptionId: 'two' });
    peer.request('detach', { action: 'detachView', subscriptionId: 'one' });
    rejected.reject(new Error('Late fixture refusal'));
    await rejected.promise.catch(() => undefined);
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.signal.aborted).toBe(false);
    expect(sent).toContainEqual(expect.objectContaining({ id: 'second' }));
  } finally {
    controller.abort();
    view.dispose();
  }
}, processTimeout);

it.each(['resolve', 'reject'] as const)(
  'fences a delayed installation that can %s while the host replaces its folder runtime',
  async (settle) => {
    const release = deferred<void>();
    const installing = deferred<void>();
    const nextInstalled = deferred<void>();
    const observed: string[] = [];
    let receive = (_event: unknown) => {};
    let epoch = 'old';
    const client = connectHostView({
      async request({ action }) {
        return action === 'detachView' ? { ok: true } : {
          ok: true, value: { version: 1, epoch, revision: 0, view: projectHostView(initialState()) },
        };
      },
      receive(_id, listener) {
        receive = listener;
        return () => {};
      },
      onLoss: () => () => {},
    }, {
      async beforeInstall(snapshot) {
        if (snapshot.epoch !== 'old') return;
        installing.resolve();
        await release.promise;
      },
      changed(replica) {
        observed.push(replica.snapshot.epoch);
        if (replica.snapshot.epoch === 'new') nextInstalled.resolve();
      },
      effect: () => {},
      failed: nextInstalled.reject,
    });
    await installing.promise;
    receive({ kind: 'suspended' });
    if (settle === 'resolve') release.resolve();
    else release.reject(new Error('Retired install failed'));
    await release.promise.catch(() => undefined);
    await Promise.resolve();
    expect(observed).toEqual([]);
    epoch = 'new';
    receive({ kind: 'invalidated' });
    await nextInstalled.promise;
    expect(observed).toEqual(['new']);
    client.close();
  },
  processTimeout,
);

it('attach during a commit cannot miss the commit', async () => {
  const options = fixture();
  const edit = await seed(options);
  const host = await processHost(options);
  const caller = callerView(host);
  try {
    await fixtureCall(host, 'load', edit.dealId);
    await host.command('arm', 'hold');
    const saving = caller.edit(edit);
    await host.control.next('pending');
    expect(await fixtureCall(host, 'hold view response')).toBe(true);
    const attaching = caller.attach();
    const revision = Number(await host.control.next('held view revision'));
    host.control.send('release');
    await saving;
    const expected = await fixtureCall(host, 'host view') as ViewSnapshot;
    expect(expected.revision).toBeGreaterThan(revision);
    host.control.send('release view response');
    await attaching;
    expect(await caller.revision(expected.revision)).toEqual(expected);
    expect(await caller.firstChangeFrom()).toBe(revision);
  } finally {
    host.control.send('release view response');
    await host.close();
  }
}, processTimeout);
