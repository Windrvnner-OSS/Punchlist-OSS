import { expect, test, vi } from 'vitest';
import type { Store } from '../../src/app/store';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { ulidIds } from '../../src/adapters/mocks';
import { composeBackend } from '../../src/backend/compose';
import { Deal, Operation, Question, wordingHash } from '../../src/domain/model';
import { ok, resultValue } from '../../src/domain/result';
import { fixture, processTimeout, seed } from '../desktop/hostLifecycleHarness';
import { withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { exchange } from '../fixtures/portfolioConflicts';

test('deal deletion keeps unseen peer work', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  const twinId = ulidIds.next('d');
  const laptop = fixture();
  await withCatalogHost(async (host, office) => {
    const peer = composeBackend(laptop.backendOptions(laptop.folder));
    try {
      const { store, backend } = host.active()!;
      const { dealId, questionId } = input;
      const client = createCatalogSession(store, { kind: 'desktop' });
      const before = resultValue(await backend.repo.list('op'));
      const typed = resultValue(await client.dispatch({ name: 'DeleteDeal', input: { dealId } }));
      if (typed.kind !== 'confirmation') throw new Error('Expected confirmation');
      expect(typed).toMatchObject({
        stage: 'typeDealName', impact: { dealLabel: 'Project Journal fixture (Office)' },
      });
      exchange(office.folder, laptop.folder);
      resultValue(await peer.repo.sync!());
      const row = resultValue(await peer.repo.get('question', questionId))!;
      const response = '  Text from the other PC  ';
      resultValue(await peer.repo.transaction({
        writes: [{
          kind: 'question', id: questionId, expectedRev: row.rev,
          data: { ...Question.parse(row.envelope.data), response },
        }],
      }));
      exchange(laptop.folder, office.folder);
      resultValue(await backend.repo.sync!());
      const final = resultValue(await client.confirm(typed.receipt, {
        kind: 'typeName', name: 'Project Journal fixture',
      }));
      if (final.kind !== 'confirmation') throw new Error('Expected final confirmation');
      expect(resultValue(await backend.repo.list('op'))).toEqual(before);
      const deleted = resultValue(await client.confirm(final.receipt, { kind: 'approve' }));
      if (deleted.kind !== 'command') throw new Error('Expected deletion');
      expect(resultValue(await backend.repo.get('deal', dealId))).toBeNull();
      expect(resultValue(await backend.repo.get('deal', twinId))).not.toBeNull();
      expect(Operation.parse(resultValue(await backend.repo.get('op', deleted.opId))?.envelope.data).inverse)
        .toBeUndefined();
      exchange(office.folder, laptop.folder);
      const sync = resultValue(await peer.repo.sync!());
      expect(sync.unseen?.map(({ dealId }) => dealId)).toContain(dealId);
      const recovered = resultValue(await peer.repo.recover!(dealId, {
        name: 'Project Journal fixture (recovered)', person: 'Laptop analyst',
      }));
      expect(resultValue(await peer.repo.get('question', recovered.ids[questionId]))?.envelope.data)
        .toMatchObject({ response });
    } finally {
      await peer.close();
    }
  }, async (options) => {
    input = await seed(options);
    await seedTwin(options, input.dealId, twinId);
  });
}, processTimeout);

async function seedTwin(options: ReturnType<typeof fixture>, dealId: string, twinId: string) {
  const backend = composeBackend(options.backendOptions(options.folder));
  try {
    const original = resultValue(await backend.repo.get('deal', dealId))!;
    const deal = Deal.parse(original.envelope.data);
    resultValue(await backend.repo.transaction({
      writes: [
        { kind: 'deal', id: deal.id, data: { ...deal, counterparty: 'Office' }, expectedRev: original.rev },
        { kind: 'deal', id: twinId, data: { ...deal, id: twinId, counterparty: 'Twin' }, expectedRev: null },
      ],
      index: { dealId: '_', add: [{ kind: 'deal', id: twinId }] },
    }));
  } finally {
    await backend.close();
  }
}

test('both operation controls enforce sign-in on both peers', async () => {
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const opId = ulidIds.next('op');
    const read = vi.spyOn(backend.repo, 'get');
    const signedOut = vi.spyOn(store, 'readOnly').mockReturnValue('Sign in to make changes');
    try {
      for (const kind of ['desktop', 'outside'] as const) {
        const session = createCatalogSession(store, { kind });
        for (const name of ['Undo', 'DiscardOperation']) {
          await expect(session.dispatch({ name, input: { opId } })).resolves.toMatchObject({
            ok: false, error: { kind: 'rejected', reason: 'signedOut' },
          });
        }
      }
      expect(read.mock.calls.filter(([kind]) => kind === 'op')).toEqual([]);
    } finally {
      read.mockRestore();
      signedOut.mockRestore();
    }
  });
}, processTimeout);

test('deal deletion refuses to preview without a first observation', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const client = createCatalogSession(store, { kind: 'outside' });
    const request = { name: 'DeleteDeal', input: { dealId: input.dealId } };
    const repo = backend.repo;
    const original = repo.seen;
    const refusal = { kind: 'unreachable', message: 'Folder refused' } as const;
    try {
      repo.seen = undefined;
      await expect(client.dispatch(request)).resolves.toMatchObject({ ok: false, error: { kind: 'rejected' } });
      repo.seen = async () => ({ ok: false, error: refusal });
      await expect(client.dispatch(request)).resolves.toEqual({ ok: false, error: refusal });
    } finally {
      repo.seen = original;
    }
  }, async (options) => {
    input = await seed(options);
  });
}, processTimeout);

test('a detached peer cannot publish a receipt after a cold load', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const abort = new AbortController();
    const client = createCatalogSession(store, { kind: 'outside' }, abort.signal);
    const original = backend.repo.list.bind(backend.repo);
    const list = vi.spyOn(backend.repo, 'list').mockImplementation(async (kind, dealId) => {
      if (kind === 'question' && dealId === input.dealId) abort.abort();
      return original(kind, dealId);
    });
    try {
      await expect(client.dispatch({
        name: 'DeleteQuestion', input: { dealId: input.dealId, questionId: input.questionId },
      })).resolves.toMatchObject({ ok: false, error: { kind: 'notFound' } });
      expect(await backend.repo.get('question', input.questionId))
        .toMatchObject({ ok: true, value: expect.anything() });
    } finally {
      list.mockRestore();
    }
  }, async (options) => {
    input = await seed(options);
  });
}, processTimeout);

test('an interrupted hosted deletion needs a new confirmation', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const client = createCatalogSession(store, { kind: 'desktop' });
    const initial = resultValue(await client.dispatch({ name: 'DeleteDeal', input: { dealId: input.dealId } }));
    if (initial.kind !== 'confirmation') throw new Error('Expected first confirmation');
    const final = resultValue(await client.confirm(initial.receipt, {
      kind: 'typeName', name: 'Project Journal fixture',
    }));
    if (final.kind !== 'confirmation') throw new Error('Expected final confirmation');
    const transaction = backend.repo.transaction.bind(backend.repo);
    const refuse = vi.spyOn(backend.repo, 'transaction').mockImplementation(async (tx) => tx.purgeDeal
      ? { ok: false, error: { kind: 'storageFull', message: 'Folder full' } } : transaction(tx));
    try {
      await expect(client.confirm(final.receipt, { kind: 'approve' })).resolves.toMatchObject({
        ok: false, error: { kind: 'storageFull' },
      });
    } finally {
      refuse.mockRestore();
    }
    const [operation] = store.interruptedOps();
    expect(operation.input).toEqual({ confirmationRequired: true, dealId: input.dealId });
    await expect(store.retryOp(operation.id)).resolves.toMatchObject({
      ok: false, error: { kind: 'rejected', message: 'This action needs a new confirmation' },
    });
    expect(store.get().deals[input.dealId]).toBeDefined();
  }, async (options) => {
    input = await seed(options);
  });
}, processTimeout);

test('twin creation checks observed deals', async () => {
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const repo = backend.repo;
    const transact = repo.transaction.bind(repo);
    const race = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
      const creating = tx.writes.find(({ kind }) => kind === 'deal');
      if (creating) {
        const id = ulidIds.next('d');
        const data = { ...Deal.parse(creating.data), id };
        resultValue(await transact({
          writes: [{ kind: 'deal', id, data, expectedRev: null }],
          index: { dealId: '_', add: [{ kind: 'deal', id }] },
        }));
      }
      return transact(tx);
    });
    try {
      const client = createCatalogSession(store, { kind: 'outside' });
      await expect(client.dispatch({
        name: 'CreateDeal', input: { name: 'New', counterparty: 'North', folders: [] },
      })).resolves.toMatchObject({ ok: false, error: { kind: 'conflict' } });
      const deals = resultValue(await repo.list('deal')).map(({ envelope }) => Deal.parse(envelope.data));
      expect(deals.filter(({ name }) => name === 'Project New')).toHaveLength(1);
    } finally {
      race.mockRestore();
    }
  });
}, processTimeout);

test('Undo serializes on the durable original even when the displayed operation is stale', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const left = createCatalogSession(store, { kind: 'desktop' });
    const right = createCatalogSession(store, { kind: 'outside' });
    const edited = resultValue(await left.dispatch({ name: 'EditQuestionField', input }));
    if (edited.kind !== 'command') throw new Error('Expected command');
    const row = resultValue(await backend.repo.get('op', edited.opId))!;
    const original = Operation.parse(row.envelope.data);
    resultValue(await backend.repo.transaction({
      writes: [{ kind: 'op', id: edited.opId, expectedRev: row.rev, data: { ...original, targets: [] } }],
    }));
    const undo = { name: 'Undo', input: { opId: edited.opId } };
    expect(resultValue(await backend.repo.get('op', edited.opId))?.envelope.data).toMatchObject({ targets: [] });
    const results = await Promise.all([left.dispatch(undo), right.dispatch(undo)]);
    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    expect(results.find(({ ok }) => !ok)).toMatchObject({
      ok: false, error: { kind: 'rejected', message: 'Already undone' },
    });
    expect(store.get().questions[input.questionId].text).toBe('Original');
    const final = Operation.parse(resultValue(await backend.repo.get('op', edited.opId))?.envelope.data);
    expect(final.undoneBy).toEqual(expect.any(String));
  }, async (options) => {
    input = await seed(options);
  });
}, processTimeout);

test('folder removal rejects a changed folder', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host, options) => {
    const { store } = host.active()!;
    const { dealId } = input;
    const path = options.folder;
    resultValue(await store.dispatch(store.commandNamed('AddFolders')!, {
      dealId, folders: [{ path, label: 'Original folder', files: 0, size: '0 B' }],
    }));
    const peer = createCatalogSession(store, { kind: 'outside' });
    const seen = resultValue(await peer.dispatch({ name: 'RemoveFolder', input: { dealId, path } }));
    if (seen.kind !== 'confirmation') throw new Error('Expected confirmation');
    resultValue(await store.dispatch(store.commandNamed('EditDeal')!, {
      dealId, folder: { path, label: 'Renamed folder' },
    }));
    await expect(peer.confirm(seen.receipt, { kind: 'approve' })).resolves.toMatchObject({
      ok: false, error: { kind: 'conflict' },
    });
    expect(store.get().deals[dealId].folders[0].label).toBe('Renamed folder');
  }, async (options) => {
    input = await seed(options);
  });
}, processTimeout);

test('membership checks actor and parent', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const peer = createCatalogSession(store, { kind: 'outside' });
    const { dealId } = input;
    const request = { name: 'SetDealMember', input: { dealId, on: false } };
    const first = resultValue(await peer.dispatch(request));
    if (first.kind !== 'confirmation') throw new Error('Expected confirmation');
    resultValue(await store.dispatch(store.commandNamed('EditDeal')!, { dealId, name: 'Renamed' }));
    await expect(peer.confirm(first.receipt, { kind: 'approve' })).resolves.toMatchObject({
      ok: false, error: { kind: 'conflict' },
    });
    const second = resultValue(await peer.dispatch(request));
    if (second.kind !== 'confirmation') throw new Error('Expected confirmation');
    const readOnly = vi.spyOn(store, 'readOnly').mockReturnValue('Sign in to make changes');
    try {
      await expect(peer.confirm(second.receipt, { kind: 'approve' })).resolves.toMatchObject({
        ok: false, error: { kind: 'rejected', reason: 'signedOut' },
      });
    } finally {
      readOnly.mockRestore();
    }
  }, async (options) => {
    input = await seed(options);
  });
}, processTimeout);

test('folder rollback retires the old runtime confirmation receipts', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host, options) => {
    const runtime = host.active()!;
    const session = createCatalogSession(runtime.store, { kind: 'outside' }, runtime.retired);
    const preview = resultValue(await session.dispatch({
      name: 'DeleteDeal', input: { dealId: input.dealId },
    }));
    if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
    const candidate = fixture();
    const actual = options.backendOptions.getMockImplementation()!;
    options.backendOptions.mockImplementation((folder) => {
      if (folder === candidate.folder) throw new Error('Candidate refused');
      return actual(folder);
    });
    expect(await host.changeFolder(candidate.folder)).toMatchObject({ ok: false });
    expect(host.active()).not.toBe(runtime);
    expect(host.active()?.folder).toBe(options.folder);
    await expect(session.confirm(preview.receipt, { kind: 'typeName', name: 'Project Journal fixture' }))
      .resolves.toMatchObject({ ok: false, error: { kind: 'notFound' } });
    expect(host.active()?.store.get().deals[input.dealId]).toBeDefined();
  }, async (options) => {
    input = await seed(options);
  });
}, processTimeout);

test('batch keeps its approved worklist', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const { dealId, questionId } = input;
    const peer = createCatalogSession(store, { kind: 'outside' });
    const draft = vi.spyOn(backend.ai, 'draft').mockResolvedValue(ok({ status: 'found', text: 'Draft', sources: [] }));
    try {
      const preview = resultValue(await peer.dispatch({ name: 'DraftAll', input: { dealId } }));
      if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
      resultValue(await store.dispatch(store.commandNamed('CreateQuestion')!, { dealId, text: 'A later question' }));
      const outcome = resultValue(await peer.confirm(preview.receipt, { kind: 'approve' }));
      expect(outcome).toEqual({ kind: 'action', data: [{ questionId, outcome: 'drafted' }] });
      expect(draft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ questionId }));
      const later = Object.values(store.get().questions).find(({ text }) => text === 'A later question');
      expect(later?.draft).toBeUndefined();
    } finally {
      draft.mockRestore();
    }
  }, async (options) => {
    input = await seed(options);
  });
}, processTimeout);

test('chat detects a new response or link', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const { dealId, questionId } = input;
    const repo = backend.repo;
    const transact = repo.transaction.bind(repo);
    const race = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
      if (tx.writes.some(({ kind }) => kind === 'question')) {
        const current = resultValue(await repo.get('question', questionId))!;
        resultValue(await transact({
          writes: [{
            kind: 'question', id: questionId, expectedRev: current.rev,
            data: { ...Question.parse(current.envelope.data), response: 'Response from a peer' },
          }],
        }));
      }
      return transact(tx);
    });
    try {
      const peer = createCatalogSession(store, { kind: 'desktop' });
      await expect(peer.dispatch({
        name: 'UseAsResponse', input: { dealId, questionId, text: 'From chat' },
      })).resolves.toMatchObject({ ok: false, error: { kind: 'conflict' } });
      expect(resultValue(await repo.get('question', questionId))?.envelope.data)
        .toMatchObject({ response: 'Response from a peer' });
    } finally {
      race.mockRestore();
    }
  }, async (options) => {
    input = await seed(options);
  });
}, processTimeout);

test('draft stops at the first refusal', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const { dealId, questionId } = input;
    const repo = backend.repo;
    const row = resultValue(await repo.get('question', questionId))!;
    const question = Question.parse(row.envelope.data);
    const draft = { status: 'found', text: 'Draft', forWording: wordingHash(question.text) };
    resultValue(await repo.transaction({
      writes: [{ kind: 'question', id: questionId, expectedRev: row.rev, data: { ...question, draft } }],
    }));
    const peer = createCatalogSession(store, { kind: 'outside' });
    const target = { dealId, questionId, replacement: { over: '', typed: '  Keep this text  ' } };
    const request = { name: 'AcceptDraft', input: target };
    const preview = resultValue(await peer.dispatch(request));
    if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
    const transact = repo.transaction.bind(repo);
    const race = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
      const op = tx.writes.find(({ kind }) => kind === 'op')?.data as Operation | undefined;
      if (op?.command === 'AcceptDraft' && tx.writes.some(({ kind }) => kind === 'question')) {
        return { ok: false, error: { kind: 'storageFull', message: 'Second write refused' } };
      }
      return transact(tx);
    });
    try {
      await expect(peer.confirm(preview.receipt, { kind: 'approve' })).resolves.toMatchObject({
        ok: false, error: { kind: 'storageFull', message: 'Second write refused' },
      });
      expect(resultValue(await repo.get('question', questionId))?.envelope.data).toMatchObject({
        response: target.replacement.typed, draft,
      });
      await expect(peer.dispatch(request)).resolves.toMatchObject({
        ok: false, error: { kind: 'conflict', reason: 'changedElsewhere' },
      });
    } finally {
      race.mockRestore();
    }
  }, async (options) => {
    input = await seed(options);
  });
}, processTimeout);

test('edit checks the whole layer change', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const store = host.active()!.store;
    const { dealId } = input;
    await store.loadDeal(dealId);
    for (const layer of ['product', 'sector']) {
      for (const name of ['Old', 'New']) {
        await runCommand(store, 'BringInList', { list: { layer, name, items: [{ text: `${layer} ${name}` }] } });
      }
    }
    await runCommand(store, 'EditDeal', { dealId, product: 'Old', sector: 'Old' });
    const peer = createCatalogSession(store, { kind: 'outside' });
    const request = { name: 'EditDeal', input: { dealId, product: 'New', sector: 'New', swap: true } };
    const first = resultValue(await peer.dispatch(request));
    expect(first).toMatchObject({ kind: 'confirmation', impact: { off: 2, on: 2 } });
    if (first.kind !== 'confirmation') throw new Error('Expected confirmation');
    await runCommand(store, 'BringInList', {
      list: { layer: 'sector', name: 'New', items: [{ text: 'Replacement sector item' }] },
    });
    await expect(peer.confirm(first.receipt, { kind: 'approve' })).resolves.toMatchObject({
      ok: false, error: { kind: 'conflict' },
    });
    const second = resultValue(await peer.dispatch(request));
    if (second.kind !== 'confirmation') throw new Error('Expected confirmation');
    await expect(peer.confirm(second.receipt, { kind: 'approve' })).resolves.toMatchObject({
      ok: true, value: { kind: 'command' },
    });
    expect(Object.values(store.get().items).filter(({ off }) => !off).map(({ text }) => text).sort())
      .toEqual(['Replacement sector item', 'product New']);
  }, async (options) => {
    input = await seed(options);
  });
}, processTimeout);

function runCommand(store: Store, name: string, input: unknown) {
  return store.dispatch(store.commandNamed(name)!, input).then(resultValue);
}

test('editing a returned preview does not alter the stored observation', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { dealId, questionId } = input;
    const peer = createCatalogSession(host.active()!.store, { kind: 'desktop' });
    const preview = resultValue(await peer.dispatch({
      name: 'DeleteQuestion', input: { dealId, questionId },
    }));
    if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
    preview.affected[0].label = 'A client-side display label';
    await expect(peer.confirm(preview.receipt, { kind: 'approve' })).resolves.toMatchObject({
      ok: true, value: { kind: 'command' },
    });
  }, async (options) => {
    input = await seed(options);
  });
}, processTimeout);
