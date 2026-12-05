import { retireWindowCatalog } from '../../src/app/windowCatalog';
import { windowCatalog } from '../../src/app/windowCatalog';
import { Question } from '../../src/domain/model';
import { CreateDeal } from '../../src/app/commands/deals';
import { flushKeptDrafts, initializeKeptText, moveKey } from '../../src/app/keptText';
import { connectHostView } from '../../src/shell/hostBridge';
import { CreateFinding } from '../../src/app/commands/findings';
import { change, frames, ready } from './peerRenderKit';
import { deserialize, serialize } from 'node:v8';
import { fail, resultValue } from '../../src/domain/result';
import { deferred } from '../fixtures/deferred';
import { emptyDeal, make } from './dealKit';
import { CreateQuestion, EditQuestionField } from '../../src/app/commands/questions';
import { expect, it, vi } from 'vitest';
import { createHostChanges, type ViewChange } from '../../src/app/hostChanges';
import { suggestionCheckKey } from '../../src/app/suggestionCheck';
import { projectHostView } from '../../src/app/hostView';
import { initialState, type State } from '../../src/app/state';
import { applyViewChange, composeState, createHostReplica } from '../../src/shell/hostReplica';

it('projects only the visible fields of operations and messages', () => {
  const state = initialState();
  state.ops.op = {
    id: 'op', command: 'Edit', targets: ['q'], state: 'succeeded', startedAt: 'now',
    input: { hidden: true }, inverse: { command: 'Undo', input: {} }, window: 'private',
  };
  state.threads.chat = [{
    id: 'message', role: 'ai', text: 'Exact text', state: 'done', at: 'now', thread: { private: true },
  } as unknown as (typeof state.threads.chat)[number]];
  const projection = projectHostView(state);
  for (const view of [JSON.parse(JSON.stringify(projection)), deserialize(serialize(projection))]) {
    expect(view.buckets.ops.op).toEqual({
      id: 'op', command: 'Edit', targets: ['q'], state: 'succeeded', startedAt: 'now', hasInverse: true,
    });
    expect(view.buckets.threads.chat).toEqual([
      { id: 'message', role: 'ai', text: 'Exact text', state: 'done', at: 'now' },
    ]);
    expect(view.status.signin).toBeNull();
  }
});

it('attach during a commit cannot miss the commit', () => {
  let state = initialState();
  let notify = (_state: typeof state) => {};
  const publisher = createHostChanges({
    get: () => state,
    subscribe: (listener) => {
      notify = listener;
      return () => {};
    },
    onRenamed: () => () => {},
  }, 'host');
  const first: ViewChange[] = [];
  const attachment = publisher.attachView((change) => first.push(change));
  state = { ...state, prefs: { ...state.prefs, model: 'local' } };
  notify(state);
  expect(first).toEqual([]);
  state = { ...state, dealLoad: { deal: 'loaded' } };
  notify(state);
  expect(first).toHaveLength(1);
  expect(first[0].from).toBe(attachment.snapshot.revision);
  const second = publisher.attachView(() => {});
  expect(second.snapshot.revision).toBe(first[0].to);
  expect(second.snapshot.view.buckets.dealLoad).toEqual({ deal: 'loaded' });
  attachment.dispose();
  publisher.dispose();
});

it.each(['loaded', 'held'] as const)('publishes audited receipt coherently with %s history', async (mode) => {
  const made = make();
  const { store, repo } = made;
  const dealId = await emptyDeal(made);
  expect((await store.dispatch(CreateQuestion, { dealId, text: 'Question?' })).ok).toBe(true);
  const [questionId] = Object.keys(store.get().questions);
  const audit = repo.audit.bind(repo);
  const started = deferred<void>();
  const release = deferred<void>();
  if (mode === 'held') {
    repo.audit = async (id) => {
      const history = await audit(id);
      started.resolve();
      await release.promise;
      return history;
    };
  }
  const history = store.loadAudit(questionId);
  if (mode === 'held') await started.promise;
  else await history;
  const publisher = createHostChanges(store, 'host');
  const changes: ViewChange[] = [];
  publisher.attachView((change) => changes.push(change));
  try {
    const result = await store.dispatch(EditQuestionField, { dealId, questionId, field: 'text', value: 'Edited?' });
    expect(result.ok).toBe(true);
    const landed = changes.filter((change) => change.buckets.questions?.upserts[questionId]?.text === 'Edited?');
    expect(landed).toHaveLength(1);
    const [receipt] = landed;
    const operation = Object.values(receipt.buckets.ops?.upserts ?? {})[0];
    expect(operation.state).toBe('succeeded');
    if (mode === 'loaded') {
      expect(receipt.buckets.audit?.upserts[questionId].some((entry) => entry.opId === operation.id)).toBe(true);
    } else {
      expect(store.get().audit[questionId]).toBeUndefined();
      release.resolve();
      await history;
      expect(store.get().audit[questionId].some((entry) => entry.opId === operation.id)).toBe(true);
    }
  } finally {
    release.resolve();
    publisher.dispose();
    store.dispose();
  }
});

it.each([
  [null, 'session-model'],
  ['missing', 'session-model'],
  ['preferred', 'preferred'],
])('composes host session status with window model preference %s', (model, expected) => {
  const state = initialState();
  const windowState = { ...state, prefs: { ...state.prefs, model } };
  expect(composeState(undefined, windowState)).toBe(windowState);
  const host = {
    ...state,
    boot: { stage: 'ready' as const },
    signin: { out: true, apiKey: true, sso: false },
    models: [{ id: 'preferred', name: 'Preferred' }],
    sessionDefaultModel: 'session-model',
    net: { down: true },
  };
  const replica = createHostReplica({ version: 1, epoch: 'host', revision: 0, view: projectHostView(host) });
  const actual = composeState(replica, windowState);
  expect(actual.model).toBe(expected);
  expect(actual.boot).toBe(replica.snapshot.view.status.boot);
  expect(actual.net).toBe(replica.snapshot.view.status.net);
  expect(actual.signin).toEqual(host.signin);
  expect(actual.prefs).toBe(windowState.prefs);
});

it('publishes host activity and keeps dialog choices and window drafts local', () => {
  const { store } = make();
  const publisher = createHostChanges(store, 'host');
  const changes: ViewChange[] = [];
  const attachment = publisher.attachView((change) => changes.push(change));
  const replica = createHostReplica(attachment.snapshot);
  const checkKey = suggestionCheckKey('deal:d1:c0001', 'answer', 'question');
  const other = initialState();
  const windowState = { ...other, ui: { ...other.ui, confirmDraftAll: true } };
  try {
    store.ui({ settings: true, confirmDraftAll: true });
    expect(changes).toHaveLength(0);
    store.activity({
      suggestionChecks: { [checkKey]: 'asking' },
      researching: { answer: { steps: [], ms: 3 } },
      batch: { dealId: 'deal', total: 3, done: 1, stopping: false },
      missingFolders: { tops: [], missing: 1, placed: 0 },
    });
    expect(changes).toHaveLength(1);
    expect(changes[0].events).toEqual([
      { kind: 'progress', bucket: 'researching', id: 'answer', value: { steps: [], ms: 3 } },
    ]);
    expect(changes[0].buckets.suggestionChecks).toEqual({ upserts: { [checkKey]: 'asking' }, deletes: [] });
    expect(applyViewChange(replica, changes[0])).toBe('applied');
    const composed = composeState(replica, windowState);
    expect(composed.ui.batch).toEqual(store.get().ui.batch);
    expect(composed.ui.missingFolders).toEqual(store.get().ui.missingFolders);
    expect(composed.activity.suggestionChecks).toEqual({ [checkKey]: 'asking' });
    store.activity({ suggestionChecks: {} });
    expect(applyViewChange(replica, changes[1])).toBe('applied');
    expect(composeState(replica, windowState).activity.suggestionChecks).toEqual({});
    expect(composed.ui.researching).toEqual(store.get().ui.researching);
    expect(composed.ui.confirmDraftAll).toBe(true);
    expect(composed.ui.settings).toBe(false);
  } finally {
    publisher.dispose();
    store.dispose();
  }
});

it('does not publish audit early when history overlaps a landed write with a held receipt', async () => {
  const made = make();
  const { store, repo } = made;
  const dealId = await emptyDeal(made);
  expect((await store.dispatch(CreateQuestion, { dealId, text: 'Before' })).ok).toBe(true);
  const [questionId] = Object.keys(store.get().questions);
  const landed = deferred<void>();
  const release = deferred<void>();
  const transaction = repo.transaction.bind(repo);
  repo.transaction = async (tx) => {
    const result = await transaction(tx);
    if (tx.writes.some((write) => write.kind === 'question' && write.id === questionId)) {
      landed.resolve();
      await release.promise;
    }
    return result;
  };
  const read = deferred<void>();
  const audit = repo.audit.bind(repo);
  repo.audit = async (id) => {
    const result = await audit(id);
    read.resolve();
    return result;
  };
  const write = store.dispatch(EditQuestionField, { dealId, questionId, field: 'text', value: 'After' });
  try {
    await landed.promise;
    const history = store.loadAudit(questionId);
    await read.promise;
    expect(store.get().questions[questionId].text).toBe('Before');
    expect(store.get().audit[questionId]).toBeUndefined();
    release.resolve();
    expect((await write).ok).toBe(true);
    await history;
    expect(store.get().audit[questionId]).toEqual(resultValue(await audit(questionId)));
  } finally {
    release.resolve();
    await write;
    store.dispose();
  }
});

it('publishes a peer finding before the deferred renderer frame', async () => {
  const app = await ready();
  const { store, dealId } = app;
  vi.spyOn(store.services.ai, 'gaps').mockImplementation(() => new Promise(() => {}));
  const created = await store.dispatch(CreateFinding, { dealId, title: 'Previous finding', workstream: 'Legal' });
  expect(created.ok).toBe(true);
  const [findingId] = Object.keys(store.get().findings);
  store.ui({ route: { name: 'deal', dealId } });
  const frame = frames();
  const publisher = createHostChanges(store, 'host');
  const changes: ViewChange[] = [];
  publisher.attachView((delta) => changes.push(delta));
  const rendered: string[] = [];
  const stop = store.subscribe((state) => rendered.push(state.findings[findingId].title), { peerFrame: true });
  try {
    await change(app, 'finding', findingId, { title: 'Peer finding' });
    expect(changes.some((delta) => delta.buckets.findings?.upserts[findingId]?.title === 'Peer finding')).toBe(true);
    expect(rendered).toEqual([]);
    expect(frame.pending.size).toBe(1);
    frame.flush();
    expect(rendered).toEqual(['Peer finding']);
  } finally {
    stop();
    publisher.dispose();
    store.dispose();
  }
});

type ReceiptFault = 'target refused' | 'throw before landing' | 'throw after landing' | 'journal refused';

function faultRepository(repo: ReturnType<typeof make>['repo'], mode: ReceiptFault) {
  const original = repo.transaction.bind(repo);
  const targetStarted = deferred<void>();
  const release = deferred<void>();
  let targetAttempted = false;
  repo.transaction = async (tx) => {
    if (tx.writes.some(({ kind }) => kind === 'question')) {
      targetAttempted = true;
      targetStarted.resolve();
      await release.promise;
      if (mode === 'target refused') return fail({ kind: 'storageFull', message: 'Target refused' });
      if (mode === 'throw before landing') throw new Error('Before target landing');
      if (mode === 'throw after landing') {
        const entries = tx.audit ?? [];
        const [entry] = entries;
        await original({ ...tx, audit: [...entries, { ...entry, field: 'response', to: 'Exact reply' }] });
        throw new Error('After target landing');
      }
      return original(tx);
    }
    if (targetAttempted && mode === 'journal refused') {
      return fail({ kind: 'storageFull', message: 'Follow-up journal refused' });
    }
    return original(tx);
  };
  return { targetStarted, release };
}

function observedReplicas(store: ReturnType<typeof make>['store']) {
  const publisher = createHostChanges(store, 'host');
  const observed: ViewChange[] = [];
  const outcomes: ReturnType<typeof applyViewChange>[] = [];
  const replicas = [0, 1].map(() => {
    const attachment = publisher.attachView((change) => {
      outcomes.push(applyViewChange(replica, change));
      if (observed.at(-1) !== change) observed.push(change);
    });
    const replica = createHostReplica(attachment.snapshot);
    return replica;
  });
  const check = () => {
    expect(outcomes.every((outcome) => outcome === 'applied')).toBe(true);
    const projection = projectHostView(store.get());
    for (const replica of replicas) expect(replica.snapshot.view).toEqual(projection);
    return projection.buckets;
  };
  return { observed, check, dispose: publisher.dispose };
}

it.each<ReceiptFault>(['target refused', 'throw before landing', 'throw after landing', 'journal refused'])(
  'separates the host receipt and journal when %s',
  async (mode) => {
    const made = make();
    const { store, repo } = made;
    const dealId = await emptyDeal(made);
    expect((await store.dispatch(CreateQuestion, { dealId, text: 'Original' })).ok).toBe(true);
    const [questionId] = Object.keys(store.get().questions);
    await store.loadAudit(questionId);
    const { targetStarted, release } = faultRepository(repo, mode);
    const views = observedReplicas(store);
    const writing = store.dispatch(EditQuestionField, { dealId, questionId, field: 'text', value: 'Changed' });
    const operation = () => Object.values(views.check().ops).find((op) => op.command === 'EditQuestionField');
    try {
      await targetStarted.promise;
      expect(operation()?.state).toBe('pending');
      expect(views.check().questions[questionId].text).toBe('Original');
      release.resolve();
      const result = await writing;
      expect(result.ok).toBe(mode === 'journal refused');
      const landed = mode === 'journal refused' || mode === 'throw after landing';
      expect(operation()?.state).toBe(landed ? 'succeeded' : 'failed');
      const successfulReceipt = mode === 'journal refused';
      const targets = views.observed.filter((change) => change.buckets.questions?.upserts[questionId]);
      expect(targets).toHaveLength(successfulReceipt ? 1 : 0);
      if (successfulReceipt) {
        const [receipt] = targets;
        expect(Object.values(receipt.buckets.ops?.upserts ?? {})[0]?.state).toBe('succeeded');
        expect(receipt.buckets.audit?.upserts[questionId].at(-1)?.opId).toBe(operation()?.id);
      } else {
        expect(views.check().questions[questionId].text).toBe('Original');
        const onDisk = resultValue(await repo.get('question', questionId));
        expect(Question.parse(onDisk?.envelope.data).text).toBe(landed ? 'Changed' : 'Original');
        if (landed) {
          const expectedHistory = resultValue(await repo.audit(questionId));
          expect(expectedHistory.filter(({ opId }) => opId === operation()?.id)).toHaveLength(2);
          const reloaded = deferred<void>();
          const stop = store.subscribe(({ questions }) => {
            if (questions[questionId].text === 'Changed') reloaded.resolve();
          });
          const reload = store.get().ui.toasts.find(({ action }) => action?.label === 'Reload')?.action?.intentId;
          expect(reload).toBeDefined();
          await expect(windowCatalog(store).dispatch({
            name: 'RunNotice', input: { intentId: reload },
          })).resolves.toMatchObject({ ok: true });
          await reloaded.promise;
          stop();
          expect(views.check().questions[questionId].text).toBe('Changed');
          await store.loadAudit(questionId);
          expect(views.check().audit[questionId]).toEqual(expectedHistory);
        }
      }
    } finally {
      release.resolve();
      await writing;
      views.dispose();
      store.dispose();
    }
  },
);

function renamedSource(initial: State) {
  let host = initial;
  let publish = (_state: State) => {};
  let renamed = (_ids: Record<string, string>) => {};
  const publisher = createHostChanges({
    get: () => host,
    subscribe: (listener) => {
      publish = listener;
      return () => {};
    },
    onRenamed: (listener) => {
      renamed = listener;
      return () => {};
    },
  }, 'host');
  function recover(previous: string, copy: string, drop: boolean) {
    const { [previous]: moved, ...deals } = host.deals;
    host = { ...host, deals: { ...deals, [copy]: { ...moved, id: copy } } };
    publish(host);
    if (drop) dropped = true;
    renamed({ [previous]: copy });
    host = { ...host, net: { down: !host.net.down } };
    publish(host);
  }
  let dropped = false;
  function deliver(change: ViewChange, listener: (event: unknown) => void) {
    if (dropped) {
      dropped = false;
      return;
    }
    listener({ kind: 'change', change });
  }
  return { publisher, deliver, recover };
}

it('moves kept text and attachments only for an in-order recovered-ID event', async () => {
  const authority = make();
  const first = await emptyDeal(authority);
  expect((await authority.store.dispatch(CreateDeal, { name: 'Second', folders: [] })).ok).toBe(true);
  const second = Object.keys(authority.store.get().deals).find((id) => id !== first)!;
  const [firstCopy, secondCopy] = [authority.store.services.ids.next('d'), authority.store.services.ids.next('d')];
  const window = make().store;
  initializeKeptText(window.services.local);
  const listeners = new Set<(ids: Record<string, string>) => void>();
  window.onRenamed = (listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  const { startKeepingDrafts } = await import('../../src/app/startKeepingDrafts');
  await startKeepingDrafts(window);
  const src = renamedSource(authority.store.get());
  const ready = deferred<void>();
  const repaired = deferred<void>();
  const attachments = [first, second].map((dealId) => ({
    id: dealId, name: 'Term sheet.pdf', state: 'done' as const, dealId, conv: `deal:${dealId}`,
  }));
  window.ui({ attachments });
  const { client, delivered } = connectRenameWindow(src, listeners, firstCopy, secondCopy, ready, repaired);
  try {
    await ready.promise;
    src.recover(first, firstCopy, false);
    expect(delivered).toEqual([{ [first]: firstCopy }]);
    expect(window.get().ui.attachments[0].dealId).toBe(firstCopy);
    src.recover(second, secondCopy, true);
    await repaired.promise;
    expect(client.get()?.snapshot.view.buckets.deals[secondCopy]).toBeDefined();
    expect(delivered).toHaveLength(1);
    expect(moveKey(`deal:${second}`)).toBe(`deal:${second}`);
    expect(window.get().ui.attachments[1]).toEqual(attachments[1]);
  } finally {
    client.close();
    retireWindowCatalog(window);
    flushKeptDrafts();
    src.publisher.dispose();
    window.dispose();
    authority.store.dispose();
  }
});

function connectRenameWindow(
  src: ReturnType<typeof renamedSource>, listeners: Set<(ids: Record<string, string>) => void>,
  firstCopy: string, secondCopy: string, ready: ReturnType<typeof deferred<void>>,
  repaired: ReturnType<typeof deferred<void>>,
) {
  const receivers = new Map<string, (event: unknown) => void>();
  const sessions = new Map<string, () => void>();
  const delivered: Record<string, string>[] = [];
  const client = connectHostView({
    async request({ action, subscriptionId }) {
      if (action === 'detachView') {
        sessions.get(subscriptionId)?.();
        sessions.delete(subscriptionId);
        return { ok: true };
      }
      const attachment = src.publisher.attachView((change) => {
        const receive = receivers.get(subscriptionId);
        if (receive) src.deliver(change, receive);
      });
      sessions.set(subscriptionId, attachment.dispose);
      return { ok: true, value: attachment.snapshot };
    },
    receive(id, listener) {
      receivers.set(id, listener);
      return () => { receivers.delete(id); };
    },
    onLoss: () => () => {},
  }, {
    changed(replica) {
      if (replica.snapshot.revision === 0) ready.resolve();
      else if (replica.snapshot.view.buckets.deals[secondCopy]) repaired.resolve();
    },
    effect(event) {
      if (event.kind !== 'renamed') return;
      expect(client.get()?.snapshot.view.buckets.deals[firstCopy]).toBeDefined();
      delivered.push(event.ids);
      for (const listener of listeners) listener(event.ids);
    },
    failed(error) {
      ready.reject(error);
      repaired.reject(error);
    },
  });
  return { client, delivered };
}
