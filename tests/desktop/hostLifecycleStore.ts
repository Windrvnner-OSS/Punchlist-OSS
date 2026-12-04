import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { watchIndexing } from '../../src/app/indexing';
import { Store } from '../../src/app/store';
import { composeBackend } from '../../src/backend/compose';
import * as folders from '../../src/backend/nodeFolder';
import { nodeFolder } from '../../src/backend/nodeFolder';
import * as windowAdapters from '../../src/backend/windowLocal';
import { windowLocal } from '../../src/backend/windowLocal';
import * as desktopHost from '../../src/desktop/host';
import { fail, ok, resultValue } from '../../src/domain/result';
import { startHost, type RunningHost } from '../../src/host/lifecycle';
import { createFolderRuntime, hostServices } from '../../src/host/runtime';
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
}, processTimeout);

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
}, processTimeout);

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
}, processTimeout);

function holdQuestionWrites(backend: ReturnType<typeof composeBackend>, pending: () => void, gate: Promise<void>) {
  const transaction = backend.repo.transaction.bind(backend.repo);
  backend.repo.transaction = async (batch) => {
    if (batch.writes.some((write) => write.kind === 'question')) {
      pending();
      await gate;
    }
    return transaction(batch);
  };
}

async function expectDurableEditAndUndo(
  options: ReturnType<typeof fixture>, input: Awaited<ReturnType<typeof seed>>, writer: Store, operationId: string,
) {
  const after = await readDurable(options, input.questionId);
  expect(after.text).toBe(input.value);
  expect(after.operation).toMatchObject({ state: 'succeeded', inverse: expect.anything() });
  expect(await writer.undo(operationId)).toMatchObject({ ok: true });
  expect((await readDurable(options, input.questionId)).text).toBe('Original');
}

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
  holdQuestionWrites(backend, pendingWritten, gate);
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
      await expectDurableEditAndUndo(options, input, writer, before.operation.id);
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
}, processTimeout);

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
}, processTimeout);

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
}, processTimeout);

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

test('host trim runs while open and stops before admitted work drains (#1739)', async () => {
  const options = fixture();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const trim = vi.fn(async () => 0);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let running: RunningHost | undefined;
  try {
    running = resultValue(await startHost({
      ...options,
      storeServices(backend) {
        backend.trim = trim;
        return hostServices(backend);
      },
    }));
    await vi.advanceTimersByTimeAsync(desktopHost.TRIM_EVERY_MS);
    expect(trim).toHaveBeenCalledOnce();
    const admitted = running.accept(async () => {
      await held;
      return ok(undefined);
    });
    const closing = running.close();
    await vi.advanceTimersByTimeAsync(desktopHost.TRIM_EVERY_MS);
    expect(trim).toHaveBeenCalledOnce();
    release();
    await admitted;
    await closing;
  } finally {
    release();
    await running?.close();
    vi.useRealTimers();
  }
}, processTimeout);

async function editHostedQuestion(store: Store, input: Awaited<ReturnType<typeof seed>>) {
  await store.loadDeal(input.dealId, { gaps: false });
  return store.dispatch(store.commandNamed('EditQuestionField')!, input);
}

test('host shares one heartbeat adapter through a failed candidate and rollback (#1739)', async () => {
  const options = fixture();
  const input = await seed(options);
  const candidate = path.join(options.home, 'candidate');
  const localFile = path.join(options.install.windowPath, 'window-local.json');
  const localData = JSON.stringify({ notThese: [] });
  writeFileSync(localFile, localData);
  const files = nodeFolder(options.install.windowPath);
  const writes = vi.spyOn(files, 'write');
  const nodeFolderOriginal = folders.nodeFolder;
  const folderSpy = vi.spyOn(folders, 'nodeFolder').mockImplementation((folder, ...args) =>
    folder === options.install.windowPath ? files : nodeFolderOriginal(folder, ...args),
  );
  const adapter = vi.spyOn(windowAdapters, 'windowLocal');
  let running: RunningHost | undefined;
  try {
    running = resultValue(await startHost({
      ...options,
      storeServices(backend) {
        if (options.backendOptions.mock.lastCall?.[0] === candidate) {
          const list = backend.repo.list.bind(backend.repo);
          backend.repo.list = (...args) => args[0] === 'op'
            ? Promise.resolve(fail({ kind: 'unreachable', message: 'Fixture journal read refused' }))
            : list(...args);
        }
        return hostServices(backend);
      },
    }));
    resultValue(await running.accept(({ store }) => editHostedQuestion(store, input)));
    expect((await running.changeFolder(candidate)).ok).toBe(false);
    expect(running.active()?.folder).toBe(options.folder);
    resultValue(await running.accept(({ store }) => editHostedQuestion(store, {
      ...input, value: 'After rollback',
    })));
    await running.close();
    expect(writes.mock.calls.map(([name]) => name)).toEqual(Array(7).fill('window-alive.json'));
    expect(writes.mock.calls.map(([, data]) => Object.keys(JSON.parse(data as string).alive).length))
      .toEqual([1, 1, 0, 0, 1, 1, 0]);
    expect(readFileSync(localFile, 'utf8')).toBe(localData);
    expect(adapter).toHaveBeenCalledExactlyOnceWith(files, expect.any(Function));
  } finally {
    await running?.close();
    adapter.mockRestore();
    folderSpy.mockRestore();
  }
}, processTimeout);

test('failed bridge setup releases the Store repository watch (#1739)', async () => {
  const options = fixture();
  const backend = composeBackend(options.backendOptions(options.folder));
  const unwatch = vi.fn(backend.repo.watch(() => undefined));
  const watch = vi.spyOn(backend.repo, 'watch').mockReturnValue(unwatch);
  const error = new Error('Fixture bridge setup refused');
  const serve = vi.spyOn(desktopHost, 'serve').mockImplementation(() => { throw error; });
  try {
    const local = windowLocal(nodeFolder(options.install.windowPath), () => undefined);
    expect(() => createFolderRuntime(options.folder, backend, { ...hostServices(backend), local })).toThrow(error);
    expect(watch).toHaveBeenCalledOnce();
    expect(unwatch).toHaveBeenCalledOnce();
  } finally {
    unwatch();
    watch.mockRestore();
    serve.mockRestore();
    await backend.close();
  }
}, processTimeout);

test.each(['shutdown', 'switch', 'rollback'])('retirement drains late Store work during %s (#1739)', async (mode) => {
  const options = fixture();
  const input = await seed(options);
  const candidate = path.join(options.home, 'candidate');
  mkdirSync(candidate);
  const held = latch();
  const late = latch();
  const finished = latch();
  const closed = vi.fn();
  const host = resultValue(await startHost({
    ...options,
    storeServices(backend) {
      const folder = options.backendOptions.mock.lastCall![0];
      const close = backend.close.bind(backend);
      backend.close = async () => {
        closed(folder);
        await close();
      };
      if (mode === 'rollback' && folder === candidate) {
        const list = backend.repo.list.bind(backend.repo);
        backend.repo.list = (...args) => args[0] === 'op'
          ? Promise.resolve(fail({ kind: 'failed', message: 'Candidate journal refused' }))
          : list(...args);
      }
      return hostServices(backend);
    },
  }));
  try {
    const store = host.active()!.store;
    await store.loadDeal(input.dealId, { gaps: false });
    const quiesce = store.quiesce.bind(store);
    vi.spyOn(store, 'quiesce').mockImplementation(() => quiesce().then(finished.release));
    const admitted = host.accept(async ({ store: original }) => {
      await held.promise;
      original.track(late.promise.then(() => editHostedQuestion(original, input)));
      return ok(undefined);
    });
    const retirement = mode === 'shutdown' ? host.close() : host.changeFolder(candidate);
    await finished.promise;
    held.release();
    await admitted;
    expect(closed).not.toHaveBeenCalled();
    late.release();
    const outcome = await retirement;
    if (outcome) expect(outcome.ok).toBe(mode === 'switch');
    expect(closed.mock.calls[0]).toEqual([options.folder]);
    expect((await readDurable(options, input.questionId)).text).toBe(input.value);
    if (mode === 'switch') expect(resultValue(await host.active()!.backend.repo.list('question'))).toEqual([]);
  } finally {
    held.release();
    late.release();
    await host.close();
  }
}, processTimeout);

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
