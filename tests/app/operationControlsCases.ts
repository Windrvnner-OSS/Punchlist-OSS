import { waitForStep } from '../deadlines';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { ulidIds } from '../adapters/mocks';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import type { Store } from '../../src/app/store';
import { composeBackend } from '../../src/backend/compose';
import { Deal, Operation } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import { startHost } from '../../src/host/lifecycle';
import { hostServices } from '../../src/host/runtime';
import { withCatalogHost } from '../host/dispatchCatalogFixture';
import { base, deferred, fixture, processTimeout, seed } from '../host/hostLifecycleHarness';
import { exchange } from '../fixtures/portfolioConflicts';

test('Discard serializes approvals and preserves the journal on a refused transaction', async () => {
  const opId = ulidIds.next('op');
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const peer = createCatalogSession(store);
    const other = createCatalogSession(store);
    const request = { name: 'DiscardOperation', input: { opId } };
    const first = resultValue(await peer.dispatch(request));
    if (first.kind !== 'confirmation') throw new Error('Expected confirmation');
    const repo = backend.repo;
    const transact = repo.transaction.bind(repo);
    const failure = { kind: 'unreachable', message: 'Disk refused this discard' } as const;
    const refused = vi.spyOn(repo, 'transaction').mockResolvedValueOnce({ ok: false, error: failure });
    try {
      expect(await peer.confirm(first.receipt, { kind: 'approve' })).toEqual({ ok: false, error: failure });
      expect(resultValue(await repo.get('op', opId))?.envelope.data).toMatchObject({ state: 'failed' });
    } finally {
      refused.mockRestore();
    }
    const left = resultValue(await peer.dispatch(request));
    const right = resultValue(await other.dispatch(request));
    if (left.kind !== 'confirmation' || right.kind !== 'confirmation') throw new Error('Expected both previews');
    const held = deferred<void>();
    const release = deferred<void>();
    const delay = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
      held.resolve();
      await release.promise;
      return transact(tx);
    });
    try {
      const pending = peer.confirm(left.receipt, { kind: 'approve' });
      await waitForStep(held.promise, 'the competing Discard transaction to start');
      await expect(other.confirm(right.receipt, { kind: 'approve' })).resolves.toMatchObject({
        ok: false, error: { kind: 'rejected', reason: 'busy' },
      });
      release.resolve();
      await expect(pending).resolves.toMatchObject({ ok: true });
      expect(resultValue(await repo.get('op', opId))?.envelope.data).toMatchObject({ state: 'discarded' });
      expect(resultValue(await repo.list('op'))).toHaveLength(1);
    } finally {
      release.resolve();
      delay.mockRestore();
    }
  }, async (options) => {
    const backend = composeBackend(options.backendOptions(options.folder));
    try {
      const operation = Operation.parse({
        id: opId, state: 'failed', command: 'EditQuestionField', input: {}, targets: [],
        startedAt: new Date(base).toISOString(),
      });
      resultValue(await backend.repo.transaction({
        writes: [{ kind: 'op', id: opId, data: operation, expectedRev: null }],
      }));
    } finally {
      await backend.close();
    }
  });
}, processTimeout);

test('the window can retry a failed immediate hosted operation using its original ID', async () => {
  const dealId = ulidIds.next('d');
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const repo = backend.repo;
    const transaction = repo.transaction.bind(repo);
    const failRename = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) =>
      tx.writes.some(({ kind }) => kind === 'deal')
        ? { ok: false, error: { kind: 'storageFull', message: 'Folder full' } } : transaction(tx));
    const peer = createCatalogSession(store);
    try {
      await expect(peer.dispatch({ name: 'EditDeal', input: { dealId, name: 'Renamed' } })).resolves.toMatchObject({
        ok: false, error: { kind: 'storageFull' },
      });
    } finally {
      failRename.mockRestore();
    }
    const [failed] = store.interruptedOps();
    expect(failed.input).toMatchObject({ dealId, name: 'Project Renamed' });
    const outside = createCatalogSession(store);
    expect(outside.describe().find(({ name }) => name === 'Retry')).toMatchObject({ confirms: false });
    const request = { name: 'Retry', input: { opId: failed.id } };
    await expect(outside.dispatch({ ...request, input: { ...request.input, force: true } }))
      .resolves.toMatchObject({ ok: false, error: { kind: 'invalid' } });
    await expect(outside.dispatch(request)).resolves.toMatchObject({
      ok: true, value: { kind: 'command', opId: failed.id },
    });
    await expect(peer.dispatch(request)).resolves.toMatchObject({ ok: false });
    expect(resultValue(await repo.list('op'))).toHaveLength(1);
    expect(store.get().deals[dealId].name).toBe('Project Renamed');
  }, async (options) => {
    const backend = composeBackend(options.backendOptions(options.folder));
    try {
      const at = new Date(base).toISOString();
      const data = Deal.parse({ id: dealId, name: 'Project Original', createdAt: at, updatedAt: at, rev: 0 });
      resultValue(await backend.repo.transaction({
        writes: [{ kind: 'deal', id: dealId, data, expectedRev: null }],
        index: { dealId: '_', add: [{ kind: 'deal', id: dealId }] },
      }));
    } finally {
      await backend.close();
    }
  });
}, processTimeout);

test('Discard uses the displayed interruption when the marker could not be written', async () => {
  let initial!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const { dealId, questionId } = initial;
    await store.loadDeal(dealId);
    const repo = backend.repo;
    const transact = repo.transaction.bind(repo);
    const failMarker = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
      if (tx.writes.some(({ kind, data }) => kind === 'question'
        || (kind === 'op' && (data as Operation)?.state === 'failed'))) {
        return { ok: false, error: { kind: 'storageFull', message: 'The write and its marker were refused' } };
      }
      return transact(tx);
    });
    try {
      const command = store.commandNamed('EditQuestionField')!;
      await expect(store.dispatch(command, initial, { noRetry: true })).resolves.toMatchObject({ ok: false });
    } finally {
      failMarker.mockRestore();
    }
    const [operation] = store.interruptedOps();
    expect(operation.state).toBe('interrupted');
    expect(resultValue(await repo.get('op', operation.id))?.envelope.data).toMatchObject({ state: 'pending' });
    const peer = createCatalogSession(store);
    const preview = resultValue(await peer.dispatch({ name: 'DiscardOperation', input: { opId: operation.id } }));
    if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
    await expect(peer.confirm(preview.receipt, { kind: 'approve' })).resolves.toMatchObject({ ok: true });
    expect(resultValue(await repo.get('op', operation.id))?.envelope.data).toMatchObject({ state: 'discarded' });
    expect(store.get().questions[questionId].text).toBe('Original');
  }, async (options) => {
    initial = await seed(options);
  });
}, processTimeout);

test('Discard checks a competing Retry under the shared operation lock', async () => {
  let initial!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    await store.loadDeal(initial.dealId);
    const repo = backend.repo;
    const transact = repo.transaction.bind(repo);
    const refuseEdit = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
      if (tx.writes.some(({ kind }) => kind === 'question')) {
        return { ok: false, error: { kind: 'storageFull', message: 'Folder full' } };
      }
      return transact(tx);
    });
    try {
      await store.dispatch(store.commandNamed('EditQuestionField')!, initial, { noRetry: true });
    } finally {
      refuseEdit.mockRestore();
    }
    const [operation] = store.interruptedOps();
    const internal = createCatalogSession(store);
    const outside = createCatalogSession(store);
    const request = { name: 'DiscardOperation', input: { opId: operation.id } };
    const left = resultValue(await internal.dispatch(request));
    const right = resultValue(await outside.dispatch(request));
    if (left.kind !== 'confirmation' || right.kind !== 'confirmation') throw new Error('Expected both previews');
    const held = deferred<void>();
    const release = deferred<void>();
    const delay = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
      if (tx.writes.some(({ kind }) => kind === 'question')) {
        held.resolve();
        await release.promise;
      }
      return transact(tx);
    });
    try {
      const retry = store.retryOp(operation.id);
      await waitForStep(held.promise, 'the competing Retry transaction to start');
      await expect(internal.confirm(left.receipt, { kind: 'approve' })).resolves.toMatchObject({
        ok: false, error: { kind: 'rejected', reason: 'busy' },
      });
      release.resolve();
      expect(await retry).toMatchObject({ ok: true, value: { opId: operation.id } });
      await expect(outside.confirm(right.receipt, { kind: 'approve' })).resolves.toMatchObject({
        ok: false, error: { kind: 'conflict' },
      });
      expect(resultValue(await repo.get('op', operation.id))?.envelope.data).toMatchObject({ state: 'succeeded' });
    } finally {
      release.resolve();
      delay.mockRestore();
    }
  }, async (options) => {
    initial = await seed(options);
  });
}, processTimeout);

test('Undo refuses malformed, missing, pending and irreversible operations', async () => {
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const peer = createCatalogSession(store);
    const undo = (opId: string) => peer.dispatch({ name: 'Undo', input: { opId } });
    await expect(undo('op_invalid')).resolves.toMatchObject({ ok: false, error: { kind: 'invalid' } });
    await expect(undo(ulidIds.next('op'))).resolves.toMatchObject({ ok: false, error: { kind: 'notFound' } });
    for (const [state, message] of [
      ['pending', 'Only a completed action can be undone'],
      ['succeeded', 'This action cannot be undone'],
    ] as const) {
      const id = ulidIds.next('op');
      const data = Operation.parse({
        id, state, command: 'DeleteDeal', input: {}, targets: [],
        startedAt: new Date(base).toISOString(),
      });
      resultValue(await backend.repo.transaction({
        writes: [{ kind: 'op', id, data, expectedRev: null }],
      }));
      await expect(undo(id)).resolves.toMatchObject({ ok: false, error: { kind: 'rejected', message } });
    }
  });
}, processTimeout);

test('Undo cannot use a different folder or PC journal after records sync', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host, options) => {
    const { store } = host.active()!;
    const first = createCatalogSession(store);
    const edited = resultValue(await first.dispatch({ name: 'EditQuestionField', input }));
    if (edited.kind !== 'command') throw new Error('Expected command');
    const request = { name: 'Undo', input: { opId: edited.opId } };
    const inspectOtherJournal = async (other: Store) => {
      await other.loadDeal(input.dealId);
      expect(other.get().questions[input.questionId].text).toBe(input.value);
      const peer = createCatalogSession(other);
      await expect(peer.dispatch(request)).resolves.toMatchObject({
        ok: false, error: { kind: 'notFound' },
      });
    };
    await withCatalogHost(
      (other) => inspectOtherJournal(other.active()!.store),
      async ({ folder }) => { exchange(options.folder, folder); },
    );
    const second = fixture();
    exchange(options.folder, second.folder);
    resultValue(await host.changeFolder(second.folder));
    await inspectOtherJournal(host.active()!.store);
  }, async (options) => {
    input = await seed(options);
  });
}, processTimeout);

test.each(['next write', 'restart'] as const)('hosted Undo recovers both receipts on %s', async (recovery) => {
  const home = fixture();
  const { dealId } = await seed(home);
  const host = resultValue(await startHost({ ...home, storeServices: hostServices }));
  const { store, backend } = host.active()!;
  const peer = createCatalogSession(store);
  const file = path.join(home.backendOptions(home.folder).localPath, `ops-${backend.installId}.json`);
  let originalId!: string;
  let inverseId!: string;
  let fault: ReturnType<typeof refuseUndoReceipts> | undefined;
  try {
    const renamed = resultValue(await peer.dispatch({ name: 'EditDeal', input: { dealId, name: 'Project Renamed' } }));
    if (renamed.kind !== 'command') throw new Error('Expected rename');
    originalId = renamed.opId;
    fault = refuseUndoReceipts(file, originalId, recovery === 'restart');
    const undone = resultValue(await peer.dispatch({ name: 'Undo', input: { opId: originalId } }));
    if (undone.kind !== 'command') throw new Error('Expected Undo');
    inverseId = undone.opId;
    expect(fault.refusals()).toBeGreaterThan(0);
    if (recovery === 'next write') expect(diskOperation(file, originalId).undoneBy).toBe(inverseId);
    else expect(diskOperation(file, originalId).undoneBy).toBeUndefined();
  } finally {
    try {
      await host.close();
    } finally {
      fault?.restore();
    }
  }
  const restarted = composeBackend(home.backendOptions(home.folder));
  try {
    const repo = restarted.repo;
    expect(resultValue(await repo.get('op', originalId))?.envelope.data).toMatchObject({ undoneBy: inverseId });
    expect(resultValue(await repo.get('op', inverseId))?.envelope.data).toMatchObject({ state: 'succeeded' });
    expect(Deal.parse(resultValue(await repo.get('deal', dealId))?.envelope.data).name).toBe('Project Journal fixture');
    const audit = resultValue(await repo.audit(dealId));
    expect(audit.filter(({ undoes }) => undoes === originalId)).toEqual([
      expect.objectContaining({ opId: inverseId, kind: 'undone' }),
    ]);
  } finally {
    await restarted.close();
  }
}, processTimeout);

function diskOperation(file: string, opId: string) {
  return Operation.parse(JSON.parse(fs.readFileSync(file, 'utf8'))[`dil/1/op/${opId}`].data);
}

function isUndoJournalWrite(target: string, file: string): boolean {
  const directory = path.dirname(target);
  return path.dirname(directory) === path.dirname(file)
    && path.basename(directory).startsWith('punchlist-staging-')
    && path.basename(target).startsWith(`${path.basename(file)}.`);
}

function refuseUndoReceipts(file: string, originalId: string, persistent: boolean) {
  const write = fs.writeFileSync;
  let refused = 0;
  const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation((target, data, options) => {
    if (typeof target === 'string' && isUndoJournalWrite(target, file) && (persistent || !refused)) {
      const records = JSON.parse(String(data)) as Record<string, { data: Operation }>;
      const original = records[`dil/1/op/${originalId}`]?.data;
      const settledUndo = Object.values(records).some(({ data }) =>
        data.command === 'Undo' && data.state === 'succeeded');
      if (original?.undoneBy || settledUndo) {
        refused++;
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      }
    }
    return write(target, data, options);
  });
  return { refusals: () => refused, restore: () => spy.mockRestore() };
}

test('Discard refuses a pending operation still running in another live window', async () => {
  const opId = ulidIds.next('op');
  const window = 'other-window';
  const operation = Operation.parse({
    id: opId, state: 'failed', command: 'EditQuestionField', input: {}, targets: [],
    startedAt: new Date(base).toISOString(),
  });
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const peer = createCatalogSession(store);
    const request = { name: 'DiscardOperation', input: { opId } };
    expect(await peer.dispatch(request)).toMatchObject({ ok: true, value: { kind: 'confirmation' } });
    const row = resultValue(await backend.repo.get('op', opId))!;
    const pending = { ...operation, state: 'pending', window };
    resultValue(store.services.local.write('alive', { [window]: store.services.clock.now() }));
    resultValue(await backend.repo.transaction({
      writes: [{ kind: 'op', id: opId, data: pending, expectedRev: row.rev }],
    }));
    expect(store.interruptedOps()).toContainEqual(expect.objectContaining({ id: opId, state: 'failed' }));
    await expect(peer.dispatch(request)).resolves.toMatchObject({
      ok: false, error: { kind: 'rejected', message: 'This action is still running in another host session' },
    });
    expect(resultValue(await backend.repo.get('op', opId))?.envelope.data).toMatchObject(pending);
  }, async (options) => {
    const backend = composeBackend(options.backendOptions(options.folder));
    try {
      resultValue(await backend.repo.transaction({
        writes: [{ kind: 'op', id: opId, data: operation, expectedRev: null }],
      }));
    } finally {
      await backend.close();
    }
  });
}, processTimeout);

test('Undo refuses an inverse whose target changed in the queue', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const { dealId, questionId } = input;
    const peer = createCatalogSession(store);
    const edited = resultValue(await peer.dispatch({ name: 'EditQuestionField', input }));
    if (edited.kind !== 'command') throw new Error('Expected edit');
    resultValue(await store.dispatch(store.commandNamed('CreateQuestion')!, { dealId, text: 'Other question' }));
    const other = Object.values(store.get().questions).find(({ id }) => id !== questionId)!;
    const repo = backend.repo;
    const get = repo.get.bind(repo);
    let reads = 0;
    const replaceInverse = vi.spyOn(repo, 'get').mockImplementation(async (kind, id) => {
      const row = await get(kind, id);
      if (kind !== 'op' || id !== edited.opId || ++reads !== 2) return row;
      const saved = resultValue(row)!;
      const original = Operation.parse(saved.envelope.data);
      const inverse = {
        command: 'EditQuestionField', input: { ...input, questionId: other.id, value: 'Unreserved write' },
      };
      resultValue(await repo.transaction({
        writes: [{ kind, id, expectedRev: saved.rev, data: { ...original, inverse } }],
      }));
      return get(kind, id);
    });
    try {
      await expect(peer.dispatch({ name: 'Undo', input: { opId: edited.opId } })).resolves.toMatchObject({
        ok: false, error: { kind: 'conflict', recordId: edited.opId, message: 'The saved action changed' },
      });
      expect(resultValue(await get('question', other.id))?.envelope.data).toMatchObject({ text: 'Other question' });
      expect(resultValue(await get('question', questionId))?.envelope.data).toMatchObject({ text: input.value });
      expect(Operation.parse(resultValue(await get('op', edited.opId))?.envelope.data).undoneBy).toBeUndefined();
    } finally {
      replaceInverse.mockRestore();
    }
  }, async (options) => {
    input = await seed(options);
  });
}, processTimeout);

test('Retry refuses hosted Undo when only the original journal revision changed', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const peer = createCatalogSession(store);
    const edited = resultValue(await peer.dispatch({ name: 'EditQuestionField', input }));
    if (edited.kind !== 'command') throw new Error('Expected command');
    const repo = backend.repo;
    const transact = repo.transaction.bind(repo);
    const refuseInverse = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) =>
      tx.writes.some(({ kind }) => kind === 'question')
        ? { ok: false, error: { kind: 'storageFull', message: 'Folder full' } } : transact(tx));
    try {
      await expect(peer.dispatch({ name: 'Undo', input: { opId: edited.opId } }))
        .resolves.toMatchObject({ ok: false, error: { kind: 'storageFull' } });
    } finally {
      refuseInverse.mockRestore();
    }
    const [undo] = store.interruptedOps();
    const original = resultValue(await repo.get('op', edited.opId))!;
    expect(undo.input).toMatchObject({ opId: edited.opId, originalRevision: original.rev });
    resultValue(await repo.transaction({
      writes: [{ kind: 'op', id: edited.opId, data: original.envelope.data, expectedRev: original.rev }],
    }));
    const writes = vi.spyOn(repo, 'transaction');
    try {
      await expect(peer.dispatch({ name: 'Retry', input: { opId: undo.id } })).resolves.toMatchObject({
        ok: false, error: { kind: 'conflict', recordId: edited.opId },
      });
      expect(writes).not.toHaveBeenCalled();
    } finally {
      writes.mockRestore();
    }
  }, async (options) => { input = await seed(options); });
}, processTimeout);

test('Retry checks a durable confirmation flag added while waiting for its record queue', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const { dealId, questionId } = input;
    await store.loadDeal(dealId, { gaps: false });
    const repo = backend.repo;
    const transact = repo.transaction.bind(repo);
    const opId = ulidIds.next('op');
    const operation = Operation.parse({
      id: opId, dealId, command: 'EditQuestionField', state: 'interrupted',
      input, targets: [questionId], startedAt: new Date(base).toISOString(),
    });
    const writeOp = (data: Operation, expectedRev: number | null) =>
      transact({ writes: [{ kind: 'op', id: opId, data, expectedRev }] });
    resultValue(await writeOp(operation, null));
    const held = deferred<void>();
    const release = deferred<void>();
    const queued = deferred<void>();
    const edit = store.commandNamed('EditQuestionField')!;
    const targets = edit.targets.bind(edit);
    const watch = vi.spyOn(edit, 'targets').mockImplementation((state, current) => {
      if (current.value === input.value) queued.resolve();
      return targets(state, current);
    });
    const delay = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
      if (tx.writes.some(({ kind }) => kind === 'question')) {
        held.resolve();
        await release.promise;
      }
      return transact(tx);
    });
    const blocking = store.dispatch(edit, { ...input, value: 'First in queue' });
    try {
      await waitForStep(held.promise, 'the blocking record write to start', 25_000);
      const peer = createCatalogSession(store);
      const retry = peer.dispatch({ name: 'Retry', input: { opId } });
      await waitForStep(queued.promise, 'the Retry to join the record queue', 25_000);
      const previous = resultValue(await repo.get('op', opId))!;
      resultValue(await writeOp({ ...operation, input: { ...input, confirmationRequired: true } }, previous.rev));
      release.resolve();
      await expect(retry).resolves.toEqual({
        ok: false, error: { kind: 'rejected', message: 'This action needs a new confirmation' },
      });
      expect(store.get().questions[questionId].text).toBe('First in queue');
    } finally {
      release.resolve();
      await blocking;
      watch.mockRestore();
      delay.mockRestore();
    }
  }, async (options) => { input = await seed(options); });
}, processTimeout);
