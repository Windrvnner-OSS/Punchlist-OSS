import { deserialize, serialize } from 'node:v8';
import { expect, it } from 'vitest';
import { CreateQuestion } from '../../src/app/commands/questions';
import { createHostChanges, type ViewChange, type ViewEffect, type ViewSnapshot } from '../../src/app/hostChanges';
import { projectHostView } from '../../src/app/hostView';
import { initialState } from '../../src/app/state';
import { applyViewChange, composeState, createHostReplica, validViewSnapshot } from '../../src/shell/hostReplica';
import type { PrivateViewEvent, PrivateViewRequest } from '../../src/shell/bridge';
import { connectHostView } from '../../src/shell/hostBridge';
import { bucketSchema } from '../../src/shell/hostViewSchema';
import { CLASH_KINDS } from '../../src/domain/model';
import { emptyDeal, make } from './dealKit';

it('requests resync for a gap, new epoch or malformed view change', () => {
  const state = initialState();
  const replica = createHostReplica({ version: 1, epoch: 'host', revision: 2, view: projectHostView(state) });
  const before = replica.snapshot;
  const change: ViewChange = {
    version: 1, epoch: 'host', from: 2, to: 3,
    buckets: { dealLoad: { upserts: { deal: 'loaded' }, deletes: [] } }, status: {}, events: [],
  };
  for (const invalid of [
    { ...change, from: 3, to: 4 }, { ...change, from: 1 }, { ...change, epoch: 'other' },
    { ...change, version: 2 }, { ...change, status: { boot: null } },
    { ...change, buckets: { questions: { upserts: { q: {} }, deletes: [] } } },
    { ...change, status: { batch: { dealId: 'd' } } },
    { ...change, events: [{ kind: 'operation', id: 'q', state: ['pending'] }] },
    deserialize(serialize({ ...change, events: Array(1) })),
    { ...change, buckets: { dealLoad: { upserts: { deal: 'loaded' }, deletes: ['deal'] } } },
  ]) {
    expect(applyViewChange(replica, invalid)).toBe('resync');
    expect(replica.snapshot).toBe(before);
  }
  expect(applyViewChange(replica, change)).toBe('applied');
  expect(applyViewChange(replica, change)).toBe('duplicate');
  const composed = composeState(replica, state);
  expect(composed.dealLoad.deal).toBe('loaded');
  expect(composed.ui.route).toBe(state.ui.route);
  expect(composed.questions).toBe(replica.snapshot.view.buckets.questions);
});

it('rejects a question stored under a different question ID', async () => {
  const made = make();
  const { store } = made;
  try {
    const dealId = await emptyDeal(made);
    expect((await store.dispatch(CreateQuestion, { dealId, text: 'First' })).ok).toBe(true);
    expect((await store.dispatch(CreateQuestion, { dealId, text: 'Second' })).ok).toBe(true);
    const view = projectHostView(store.get());
    const [first, second] = Object.values(view.buckets.questions);
    const snapshot = { version: 1 as const, epoch: 'host', revision: 0, view };
    const replica = createHostReplica(snapshot);
    const upserts = { [first.id]: second };
    const patch = {
      version: 1, epoch: 'host', from: 0, to: 1,
      buckets: { questions: { upserts, deletes: [] } }, status: {}, events: [],
    };
    const invalid = { ...snapshot, view: { ...view, buckets: { ...view.buckets, questions: upserts } } };
    expect.soft(applyViewChange(replica, patch)).toBe('resync');
    expect.soft(replica.snapshot).toBe(snapshot);
    expect(validViewSnapshot(invalid)).toBe(false);
  } finally {
    store.dispose();
  }
});

it('settles a committed command and delivers it to the healthy peer when a subscriber throws', async () => {
  const made = make();
  const { store } = made;
  const dealId = await emptyDeal(made);
  const publisher = createHostChanges(store, 'host');
  const received: ViewChange[] = [];
  publisher.attachView(({ buckets }) => {
    if (buckets.questions) throw new Error('Peer write failed');
  });
  publisher.attachView((delta) => received.push(delta));
  try {
    const result = await store.dispatch(CreateQuestion, { dealId, text: 'Committed question' });
    const [question] = Object.values(store.get().questions);
    expect(question.text).toBe('Committed question');
    expect.soft(result.ok).toBe(true);
    expect(received.some(({ buckets }) => buckets.questions?.upserts[question.id]?.text === question.text))
      .toBe(true);
  } finally {
    publisher.dispose();
    store.dispose();
  }
});


function viewBridge() {
  let answer: ViewSnapshot = {
    version: 1, epoch: 'host', revision: 2, view: projectHostView(initialState()),
  };
  let listener = (_event: unknown) => {};
  const requests: PrivateViewRequest[] = [];
  const snapshots: ViewSnapshot[] = [];
  const effects: ViewEffect[] = [];
  const failures: unknown[] = [];
  const client = connectHostView({
    async request(request) {
      requests.push(request);
      return { ok: true, value: answer };
    },
    receive(_id, receive) {
      listener = receive;
      return () => {};
    },
    onLoss: () => () => {},
  }, {
    changed: (replica) => snapshots.push(replica.snapshot),
    effect: (effect) => effects.push(effect),
    failed: (error) => failures.push(error),
  });
  return {
    client, requests, snapshots, effects, failures,
    answer: (snapshot: ViewSnapshot) => { answer = snapshot; },
    deliver: (event: PrivateViewEvent) => listener(event),
  };
}

const renamed = { kind: 'renamed', ids: { old: 'new' } } as const;

it('a gap or new epoch resnapshots without replaying writes', async () => {
  const bridge = viewBridge();
  try {
    await Promise.resolve();
    for (const { epoch, from } of [{ epoch: 'host', from: 3 }, { epoch: 'replacement', from: 4 }]) {
      const before = bridge.client.get()!.snapshot;
      const replacement = {
        ...before, epoch, revision: epoch === before.epoch ? from + 1 : 0,
        view: projectHostView({ ...initialState(), dealLoad: { deal: 'loaded' } }),
      };
      const requestCount = bridge.requests.length;
      bridge.answer(replacement);
      bridge.deliver({
        kind: 'change',
        change: { version: 1, epoch, from, to: from + 1, buckets: {}, status: {}, events: [renamed] },
      });
      expect(bridge.client.get()?.snapshot).toBe(before);
      await Promise.resolve();
      expect(bridge.client.get()?.snapshot).toEqual(replacement);
      expect(bridge.requests.slice(requestCount).map(({ action }) => action)).toEqual(['attachView', 'detachView']);
    }
    expect(bridge.effects).toEqual([]);
    expect(bridge.failures).toEqual([]);
  } finally {
    bridge.client.close();
  }
});

it('ignores a duplicate change buffered before snapshot installation', async () => {
  const bridge = viewBridge();
  try {
    const change: ViewChange = {
      version: 1, epoch: 'host', from: 2, to: 3, buckets: {}, status: {}, events: [renamed],
    };
    bridge.deliver({ kind: 'change', change });
    bridge.deliver({ kind: 'change', change: structuredClone(change) });
    await Promise.resolve();
    expect(bridge.requests.map(({ action }) => action)).toEqual(['attachView']);
    expect(bridge.snapshots.map(({ revision }) => revision)).toEqual([3]);
    expect(bridge.effects).toEqual([renamed]);
  } finally {
    bridge.client.close();
  }
});

it('ignores older and equal-revision live snapshots and their effects', async () => {
  const bridge = viewBridge();
  try {
    await Promise.resolve();
    const [current] = bridge.snapshots;
    const staleView = projectHostView({ ...initialState(), dealLoad: { deal: 'loaded' } });
    for (const revision of [1, current.revision]) {
      bridge.deliver({
        kind: 'snapshot', snapshot: { ...current, revision, view: staleView }, events: [renamed],
      });
      expect(bridge.client.get()?.snapshot).toBe(current);
    }
    expect(bridge.snapshots).toEqual([current]);
    expect(bridge.effects).toEqual([]);
  } finally {
    bridge.client.close();
  }
});

it('accepts a delete-versus-edit conflict whose deleted version has no raw value after JSON', () => {
  const deleted = { id: 'a', by: 'pc1', from: 'pc1', at: '2026-01-01', deleted: true, data: null, raw: undefined };
  const edited = { id: 'b', by: 'pc2', from: 'pc2', at: '2026-01-02', data: null, raw: { text: 'edit' } };
  const conflict = { kind: CLASH_KINDS[0], id: 'q1', dealId: 'd1', versions: [deleted, edited] };
  const wire = JSON.parse(JSON.stringify(conflict));
  expect('raw' in wire.versions[0]).toBe(false);
  expect(bucketSchema.conflicts.safeParse(wire).success).toBe(true);
});

it('carries kept suggestion entries in the snapshot and in subsequent bucket changes', () => {
  const { store } = make();
  const key = 'deal:d_01HXXXXXXXXXXXXXXXXV000000';
  const proposal = { answer: 'answer', question: 'question', text: 'Who signed?', proposed: true, order: 0 } as const;
  store.publishThreads({ [key]: [] }, { [key]: [proposal] });
  const publisher = createHostChanges(store, 'host');
  const replica = createHostReplica(publisher.snapshot());
  try {
    expect.soft(validViewSnapshot(publisher.snapshot())).toBe(true);
    expect.soft(composeState(replica, initialState()).suggested[key]).toEqual([proposal]);
    const statuses: string[] = [];
    publisher.attachView((change) => statuses.push(applyViewChange(replica, change)));
    const dismissed = { ...proposal, putAway: true } as const;
    store.publishThreads(store.get().threads, { [key]: [dismissed] });
    expect.soft(statuses).toEqual(['applied']);
    expect.soft(composeState(replica, initialState()).suggested[key]).toEqual([dismissed]);
  } finally {
    publisher.dispose();
    store.dispose();
  }
});
