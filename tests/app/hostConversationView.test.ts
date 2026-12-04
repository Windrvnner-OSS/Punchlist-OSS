import { expect, it, vi } from 'vitest';
import * as research from '../../src/app/chatResearch';
import { connectHostView } from '../../src/shell/hostBridge';
import { ask } from '../../src/app/conversations';
import { createHostChanges, type ViewChange } from '../../src/app/hostChanges';
import type { Message } from '../../src/app/state';
import { Store } from '../../src/app/store';
import { fail, ok } from '../../src/domain/result';
import type { ConversationStore, KeptMessage } from '../../src/ports';
import { localConversations } from '../../src/app/threads';
import { applyViewChange, createHostReplica } from '../../src/shell/hostReplica';
import { deferred } from '../fixtures/deferred';
import { make } from './dealKit';

function observeThreads(store: Store) {
  const publisher = createHostChanges(store, 'host');
  const changes: ViewChange[] = [];
  const outcomes: ReturnType<typeof applyViewChange>[] = [];
  const replicas = [0, 1].map(() => {
    const attachment = publisher.attachView((change) => {
      outcomes.push(applyViewChange(replica, change));
      if (changes.at(-1) !== change) changes.push(change);
    });
    const replica = createHostReplica(attachment.snapshot);
    return replica;
  });
  return { changes, outcomes, replicas, dispose: publisher.dispose };
}

it.each(['failed', 'storageFull'] as const)('echoes conversations after a %s save result', async (kind) => {
  const original = make().store;
  let kept: Record<string, KeptMessage[]> = {};
  let watch = () => {};
  const conversations: ConversationStore = {
    ...localConversations(original.services.local),
    load: async () => ok(kept),
    async save(key, messages) {
      if (kind === 'storageFull') kept = { ...kept, [key]: messages };
      return fail({ kind, message: 'Conversation write refused' });
    },
    watch(listener) {
      watch = listener;
      return () => { watch = () => {}; };
    },
  };
  const store = new Store({ ...original.services, conversations });
  const display = observeThreads(store);
  try {
    await store.boot();
    const question: Message = { id: 'ask', role: 'me', text: 'First question', state: 'done', at: '2026-12-03' };
    const message: Message = { ...question, id: 'answer', role: 'ai', text: 'Exact answer' };
    const prior = [question, message];
    const received = deferred<void>();
    const stop = store.subscribe((state) => {
      if (state.threads.all?.length) received.resolve();
    });
    kept = { all: prior };
    watch();
    await received.promise;
    stop();
    for (const replica of display.replicas) expect(replica.snapshot.view.buckets.threads.all).toEqual(prior);
    const next: Message = { ...question, id: 'second', text: 'Second question', at: '2026-12-04' };
    const pending: Message = { ...next, id: 'next', role: 'ai', state: 'pending', text: '' };
    const done: Message = { ...pending, state: 'done', text: 'Exact text\nfor the next answer' };
    store.setThread('all', [...prior, next, pending]);
    store.setThread('all', [...prior, next, done]);
    await store.quiesce();
    for (const replica of display.replicas) {
      expect(replica.snapshot.view.buckets.threads.all).toEqual([...prior, next, done]);
    }
    expect(kept.all.at(-1)?.text).toBe(kind === 'failed' ? message.text : done.text);
    expect(display.outcomes.every((outcome) => outcome === 'applied')).toBe(true);
    expect(display.changes.flatMap((change) => change.events)).toEqual([]);
  } finally {
    display.dispose();
    store.dispose();
    original.dispose();
  }
});

it('publishes two successive research callbacks through the conversation workflow', async () => {
  const made = make({ ai: { research: async () => ok(null) } });
  const { store } = made;
  const first = { steps: [], ms: 1 };
  const second = { steps: [], ms: 2 };
  const follow = vi.spyOn(research, 'followResearch');
  follow.mockImplementation(async (_store, _poll, _runId, _active, show) => {
    show(first);
    show(second);
  });
  const display = observeThreads(store);
  try {
    await store.boot();
    await ask(store, { kind: 'all' }, 'Summarize the facility agreement.');
    expect(display.outcomes.every((outcome) => outcome === 'applied')).toBe(true);
    const [one, two, clear] = display.changes.flatMap((change) => change.events);
    expect(one).toMatchObject({ kind: 'progress', bucket: 'researching', value: first });
    expect(two).toMatchObject({ kind: 'progress', bucket: 'researching', value: second });
    expect(clear).toMatchObject({ kind: 'progress', bucket: 'researching', value: null });
    for (const replica of display.replicas) expect(replica.snapshot.view.buckets.researching).toEqual({});
  } finally {
    follow.mockRestore();
    display.dispose();
    store.dispose();
  }
});

function heldResearchReplica(publisher: ReturnType<typeof createHostChanges>) {
  const held = deferred<void>();
  const installing = deferred<void>();
  const installed = deferred<void>();
  const order: string[] = [];
  let receive = (_event: unknown) => {};
  let dispose = () => {};
  const client = connectHostView({
    async request({ action }) {
      if (action === 'detachView') {
        dispose();
        return { ok: true };
      }
      const attachment = publisher.attachView((change) => receive({ kind: 'change', change }));
      dispose = attachment.dispose;
      return { ok: true, value: attachment.snapshot };
    },
    receive(_id, listener) {
      receive = listener;
      return () => {};
    },
    onLoss: () => () => {},
  }, {
    beforeInstall() {
      installing.resolve();
      return held.promise;
    },
    changed() {
      order.push('view');
      installed.resolve();
    },
    effect(event) {
      if (event.kind === 'progress' && event.bucket === 'researching' && event.value && 'ms' in event.value) {
        order.push(`ms ${event.value.ms}`);
      }
    },
    failed: installed.reject,
  });
  return { client, held, installing, installed, order };
}

it('delivers two real research callbacks in order after installing their final view', async () => {
  const answer = deferred<ReturnType<typeof ok<{ text: string; sources: [] }>>>();
  const { store } = make({ ai: { research: async () => ok(null), answer: () => answer.promise } });
  await store.boot();
  const publisher = createHostChanges(store, 'host');
  const { client, held, installing, installed, order } = heldResearchReplica(publisher);
  const reported = deferred<void>();
  const follow = vi.spyOn(research, 'followResearch').mockImplementation(async (_store, _poll, _id, _active, show) => {
    show({ steps: [], ms: 1 });
    show({ steps: [], ms: 2 });
    reported.resolve();
  });
  await installing.promise;
  const asking = ask(store, { kind: 'all' }, 'Summarize the facility agreement.');
  try {
    await reported.promise;
    expect(order).toEqual([]);
    expect(client.get()).toBeUndefined();
    held.resolve();
    await installed.promise;
    expect(order).toEqual(['view', 'ms 1', 'ms 2']);
    expect(Object.values(client.get()!.snapshot.view.buckets.researching)).toEqual([{ steps: [], ms: 2 }]);
  } finally {
    held.resolve();
    answer.resolve(ok({ text: 'Answer', sources: [] }));
    await asking;
    follow.mockRestore();
    client.close();
    publisher.dispose();
    store.dispose();
  }
});
