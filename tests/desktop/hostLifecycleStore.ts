import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { watchIndexing } from '../../src/app/indexing';
import { Store } from '../../src/app/store';
import { composeBackend } from '../../src/backend/compose';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { windowLocal } from '../../src/backend/windowLocal';
import { fail, ok, resultValue } from '../../src/domain/result';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { standInConverter } from '../backend/docsKit';
import { fixture, processTimeout, readDurable, seed } from './hostLifecycleHarness';

test('owned host boots one Store before serving private requests', async () => {
  const { clean, ...options } = fixture();
  try {
    const scanned = vi.fn();
    const storeServices = (backend: ReturnType<typeof composeBackend>) => {
      const list = backend.repo.list.bind(backend.repo);
      backend.repo.list = (...args) => {
        if (args[0] === 'op') scanned();
        return list(...args);
      };
      return hostServices(backend);
    };
    const host = resultValue(await startHost({ ...options, storeServices }))!;
    try {
      const first = await host.accept(async ({ store }) => ok(store));
      expect(await host.accept(async ({ store }) => ok(store))).toEqual(first);
      expect(resultValue(first)?.get().boot.stage).toBe('ready');
      expect(options.backendOptions).toHaveBeenCalledTimes(1);
      expect(scanned).toHaveBeenCalledTimes(1);
    } finally {
      await host.close();
    }
  } finally {
    clean();
  }
});

test('failed host boot closes the partial runtime', async () => {
  const { clean, ...options } = fixture();
  const closed = vi.fn();
  try {
    const storeServices = (backend: ReturnType<typeof composeBackend>) => {
      const list = backend.repo.list.bind(backend.repo);
      backend.repo.list = (...args) => args[0] === 'op'
        ? Promise.resolve(fail({ kind: 'unreachable', message: 'Fixture journal read refused' }))
        : list(...args);
      const close = backend.close.bind(backend);
      backend.close = async () => {
        await close();
        closed();
      };
      return hostServices(backend);
    };
    expect((await startHost({ ...options, storeServices })).ok).toBe(false);
    expect(closed).toHaveBeenCalledTimes(1);
  } finally {
    clean();
  }
});

test('abort before accept leaves no journal or target write', async () => {
  const { clean, ...options } = fixture();
  const host = resultValue(await startHost({ ...options, storeServices: hostServices }));
  try {
    const peer = new AbortController();
    peer.abort();
    const work = vi.fn(async () => ok(undefined));
    expect((await host.accept(work, peer.signal)).ok).toBe(false);
    expect(work).not.toHaveBeenCalled();
    expect(resultValue(await host.active()!.backend.repo.list('op'))).toEqual([]);
  } finally {
    await host.close();
    clean();
  }
});

test.each([
  ['second Store boot leaves live host operation pending on the shared repository', true],
  ['second Store with separate heartbeat storage interrupts the pending operation', false],
])('%s', async (_name, shared) => {
  const options = fixture();
  const input = await seed(options);
  const backend = composeBackend(options.backendOptions(options.folder));
  const other = composeBackend(options.backendOptions(options.folder));
  const files = nodeFolder(options.install.windowPath);
  const writes = vi.spyOn(files, 'write');
  const local = windowLocal(files, () => undefined);
  const time = { now: () => new Date(Date.now()).toISOString() };
  const writer = new Store({ ...hostServices(backend), local, clock: time });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let pendingWritten!: () => void;
  const pending = new Promise<void>((resolve) => { pendingWritten = resolve; });
  const tx = backend.repo.transaction.bind(backend.repo);
  backend.repo.transaction = async (transaction) => {
    if (transaction.writes.some((write) => write.kind === 'question')) {
      pendingWritten();
      await gate;
    }
    return tx(transaction);
  };
  let reader: Store | undefined;
  let edit: Promise<unknown> | undefined;
  vi.useFakeTimers();
  try {
    await writer.boot();
    await writer.loadDeal(input.dealId, { gaps: false });
    edit = writer.dispatch(writer.commandNamed('EditQuestionField')!, input);
    await pending;
    const before = await readDurable(options, input.questionId);
    const windowPath = shared ? options.install.windowPath : path.join(options.home, 'other-window');
    reader = new Store({
      ...hostServices(other), local: windowLocal(nodeFolder(windowPath), () => undefined), clock: time,
    });
    await reader.boot();
    const during = await readDurable(options, input.questionId);
    expect(during.text).toBe('Original');
    expect(during.operation.id).toBe(before.operation.id);
    expect(during.operation.window).toBe(before.operation.window);
    expect(during.operation.input).toEqual(input);
    if (shared) {
      expect(during).toEqual(before);
      release();
      expect(await edit).toMatchObject({ ok: true });
      const after = await readDurable(options, input.questionId);
      expect(after.text).toBe(input.value);
      expect(after.operation).toMatchObject({ state: 'succeeded', inverse: expect.anything() });
      expect(await writer.undo(before.operation.id)).toMatchObject({ ok: true });
      expect((await readDurable(options, input.questionId)).text).toBe('Original');
    } else {
      expect(during.operation.state).toBe('interrupted');
      expect(during.edit!.rev).toBeGreaterThan(before.edit!.rev);
    }
  } finally {
    release();
    await edit;
    await Promise.all([writer.quiesce(), reader?.quiesce()]);
    reader?.closing();
    reader?.dispose();
    writer.closing();
    writer.dispose();
    expect(writes.mock.calls.map(([name]) => name)).toEqual(expect.arrayContaining(['window-alive.json']));
    expect(writes.mock.calls.every(([name]) => name === 'window-alive.json')).toBe(true);
    vi.useRealTimers();
    await Promise.all([backend.close(), other.close()]);
    options.clean();
  }
}, processTimeout);

test('close refuses new work in the same turn', async () => {
  const { clean, ...options } = fixture();
  const host = resultValue(await startHost({ ...options, storeServices: hostServices }));
  const closing = host.close();
  try {
    const work = vi.fn(async () => ok(undefined));
    expect((await host.accept(work)).ok).toBe(false);
    expect(work).not.toHaveBeenCalled();
  } finally {
    await closing;
    clean();
  }
});

test('quiesce waits for a draft effect to write its reply', async () => {
  const options = fixture();
  const input = await seed(options);
  const backend = composeBackend(options.backendOptions(options.folder));
  const local = windowLocal(nodeFolder(options.install.windowPath), () => undefined);
  const store = new Store({ ...hostServices(backend), local });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let asked!: () => void;
  const started = new Promise<void>((resolve) => { asked = resolve; });
  backend.ai.draft = async () => {
    asked();
    await gate;
    return fail({ kind: 'failed', message: 'Fixture draft refused' });
  };
  vi.useFakeTimers();
  try {
    await store.boot();
    await store.loadDeal(input.dealId, { gaps: false });
    resultValue(await store.dispatch(store.commandNamed('RequestDraft')!, input));
    await started;
    const drained = vi.fn();
    const draining = store.quiesce().then(drained);
    await vi.advanceTimersByTimeAsync(0);
    expect(drained).not.toHaveBeenCalled();
    release();
    await draining;
    expect(store.get().questions[input.questionId].draft?.status).toBe('failed');
  } finally {
    release();
    await store.quiesce();
    store.closing();
    store.dispose();
    vi.useRealTimers();
    await backend.close();
    options.clean();
  }
});

test('quiesce wakes an existing indexing watcher without another read', async () => {
  const options = fixture();
  const { dealId } = await seed(options);
  const backend = composeBackend(options.backendOptions(options.folder));
  const local = windowLocal(nodeFolder(options.install.windowPath), () => undefined);
  const store = new Store({ ...hostServices(backend), local });
  const poll = vi.fn(async () => fail({ kind: 'unreachable', message: 'Fixture index status refused' }));
  backend.docs.poll = poll;
  vi.useFakeTimers();
  try {
    await store.boot();
    const followed = vi.fn();
    void watchIndexing(store, dealId).then(followed);
    await vi.advanceTimersByTimeAsync(0);
    await store.quiesce();
    expect(followed).toHaveBeenCalledOnce();
    expect(poll).toHaveBeenCalledOnce();
  } finally {
    store.closing();
    store.dispose();
    vi.useRealTimers();
    await backend.close();
    options.clean();
  }
});

test('host close waits for an indexing job launched by an accepted call', async () => {
  const options = fixture();
  const input = await seed(options);
  const room = path.join(options.home, 'room');
  mkdirSync(room);
  writeFileSync(path.join(room, 'Credit Agreement.docx'), 'Credit agreement fixture');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let converting!: () => void;
  const inConverter = new Promise<void>((resolve) => { converting = resolve; });
  const converter = standInConverter().convert;
  const convert = Object.assign(async (...args: Parameters<typeof converter>) => {
    converting();
    await gate;
    return converter(...args);
  }, { id: converter.id });
  const host = resultValue(await startHost({
    ...options,
    backendOptions: (folder) => ({ ...options.backendOptions(folder), convert }),
    storeServices: hostServices,
  }));
  try {
    resultValue(await host.accept(({ backend }) => backend.docs.index(input.dealId, [{
      path: room, label: 'Room', files: 1, size: '24 bytes', indexed: 0, reviewed: 0,
    }])));
    await inConverter;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const closed = vi.fn();
    const closing = host.close().then(closed);
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).not.toHaveBeenCalled();
    release();
    await closing;
    const indexPath = path.join(options.install.places().localPath, 'indexing.json');
    const index = readFileSync(indexPath, 'utf8');
    expect(JSON.parse(index)[input.dealId][room]).toMatchObject({ indexed: 1, finished: true });
  } finally {
    release();
    await host.close();
    vi.useRealTimers();
    options.clean();
  }
}, processTimeout);
