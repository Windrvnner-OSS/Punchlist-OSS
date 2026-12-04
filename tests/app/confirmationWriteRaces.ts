import { expect, test, vi } from 'vitest';
import { ulidIds } from '../../src/adapters/mocks';
import { prepareGuardedCommand } from '../../src/app/actionConfirmation';
import { EditQuestionField } from '../../src/app/commands/questions';
import { entryId } from '../../src/app/commands/keptVersions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { Finding, Operation, Question, Tombstone } from '../../src/domain/model';
import { ok, resultValue } from '../../src/domain/result';
import { beforeCommit, seedCatalogPortfolio, withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { deferred, processTimeout, seed } from '../desktop/hostLifecycleHarness';

type Session = ReturnType<typeof createCatalogSession>;

async function receipt(peer: Session, name: string, input: object) {
  const preview = resultValue(await peer.dispatch({ name, input }));
  if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
  return preview.receipt;
}

test.each([
  ['finding delete preserves a concurrent edit', 'DeleteFinding'],
  ['list removal preserves a concurrently edited finding', 'RemoveIssuesList'],
] as const)(
  '%s',
  async (_scenario, name) => {
    let input!: Awaited<ReturnType<typeof seed>>;
    await withCatalogHost(async (host) => {
      const { store, backend } = host.active()!;
      const { dealId } = input;
      resultValue(await store.dispatch(store.commandNamed('ImportIssuesList')!, {
        dealId, doc: 'list', list: 'Issues.xlsx',
        points: [
          { n: '1', text: 'Confirm covenant coverage', title: 'Covenant', workstream: 'Legal' },
          { n: '2', text: 'Review the deadline', title: 'Deadline', workstream: 'Legal' },
        ],
      }));
      const [finding] = Object.values(store.get().findings);
      if (name === 'RemoveIssuesList') {
        resultValue(await store.dispatch(store.commandNamed('EditFinding')!, {
          dealId, findingId: finding.id, title: 'Keep this finding', workstream: finding.workstream, body: finding.body,
        }));
      }
      const client = createCatalogSession(store, { kind: 'outside' });
      const args = name === 'DeleteFinding' ? { dealId, findingId: finding.id } : { dealId, doc: 'list' };
      const approval = await receipt(client, name, args);
      const repo = backend.repo;
      const race = beforeCommit(repo, name, async (write) => {
        const row = resultValue(await repo.get('finding', finding.id))!;
        resultValue(await write({
          writes: [{
            kind: 'finding', id: finding.id, expectedRev: row.rev,
            data: { ...Finding.parse(row.envelope.data), title: 'Concurrent edit' },
          }],
        }));
      });
      try {
        await expect(client.confirm(approval, { kind: 'approve' })).resolves.toMatchObject({
          ok: false, error: { kind: 'conflict', recordId: finding.id },
        });
        expect(resultValue(await repo.list('finding', dealId))).toHaveLength(2);
        expect(resultValue(await repo.get('finding', finding.id))?.envelope.data)
          .toMatchObject({ title: 'Concurrent edit', onLists: [expect.objectContaining({ doc: 'list' })] });
        const journal = resultValue(await repo.list('op')).map(({ envelope }) => Operation.parse(envelope.data));
        expect(journal.filter(({ command }) => command === name)).toMatchObject([{ state: 'failed' }]);
      } finally {
        race.mockRestore();
      }
    }, async (options) => {
      input = await seed(options);
    });
  },
  processTimeout,
);

test.each([false, true])('conflict selection rejects a new head (window: %s)', async (window) => {
  let seeded!: Awaited<ReturnType<typeof seedCatalogPortfolio>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const { dealId } = seeded;
    await store.loadDeal(dealId);
    const conflict = Object.values(store.get().conflicts).find(({ kind }) => kind === 'question')!;
    const { id } = conflict;
    const client = createCatalogSession(store, window ? { kind: 'desktop', window: true } : { kind: 'desktop' });
    const approval = await receipt(client, 'ResolveConflict', { dealId, recordId: id, keep: conflict.versions[0].id });
    const repo = backend.repo;
    const before = resultValue(await repo.list('question', dealId));
    const journalBefore = resultValue(await repo.list('op'));
    const auditBefore = resultValue(await repo.audit(id));
    expect(before).toHaveLength(2376);
    expect(before.filter(({ conflict }) => conflict)).toHaveLength(101);
    const race = beforeCommit(repo, 'ResolveConflict', async (write) => {
      const row = resultValue(await repo.get('question', id))!;
      const current = Question.parse(row.envelope.data);
      resultValue(await write({
        writes: [{
          kind: 'question', id, expectedRev: row.rev, beside: true,
          resolves: row.conflict?.map((head) => head.id),
          data: { ...current, text: 'A third version arrived' },
        }],
      }));
    });
    try {
      await expect(client.confirm(approval, { kind: 'approve' })).resolves.toMatchObject({
        ok: false, error: { kind: 'conflict', recordId: id, versionConflict: { versions: expect.any(Array) } },
      });
      const heads = resultValue(await repo.get('question', id))?.conflict;
      expect(heads).toHaveLength(3);
      expect(heads?.map(({ data }) => Question.parse(data).text)).toContain('A third version arrived');
      expect(heads?.map(({ id }) => id)).toEqual(expect.arrayContaining(conflict.versions.map(({ id }) => id)));
      const after = resultValue(await repo.list('question', dealId));
      expect(after.filter((row) => row.id !== id)).toEqual(before.filter((row) => row.id !== id));
      expect(resultValue(await repo.audit(id))).toEqual(auditBefore);
      const journalAfter = resultValue(await repo.list('op'));
      const newEntries = journalAfter.filter((row) => !journalBefore.some((old) => old.id === row.id));
      expect(newEntries).toHaveLength(1);
      expect(newEntries[0].envelope.data).toMatchObject({
        command: 'ResolveConflict', state: 'failed', input: { keep: conflict.versions[0].id },
      });
    } finally {
      race.mockRestore();
      client.dispose();
    }
  }, async (options) => {
    seeded = await seedCatalogPortfolio(options);
  });
}, processTimeout);

test.each(['retained note edit', 'unrelated question delete'] as const)(
  'conflict choice handles a %s',
  async (change) => {
    let seeded!: Awaited<ReturnType<typeof seedCatalogPortfolio>>;
    await withCatalogHost(async (host) => {
      const { store, backend } = host.active()!;
      const { dealId } = seeded;
      const repo = backend.repo;
      await store.loadDeal(dealId);
      const state = store.get();
      const conflict = Object.values(state.conflicts).find(({ kind }) => kind === 'question')!;
      const [kept] = conflict.versions;
      const question = Question.parse(kept.data);
      const id = entryId(question.id, question);
      const note = Tombstone.parse({
        id, kind: 'question', dealId, of: question.id, at: question.updatedAt, actor: 'Analyst', snapshot: question,
      });
      resultValue(await repo.transaction({
        writes: [{ kind: 'tombstone', id, data: note, expectedRev: null }],
        index: { dealId, add: [{ kind: 'tombstone', id }] },
      }));
      await store.retryDeal(dealId);
      const peer = createCatalogSession(store, { kind: 'outside' });
      const request = { name: 'ResolveConflict', input: { dealId, recordId: question.id, keep: kept.id } };
      if (change === 'retained note edit') {
        const approval = await receipt(peer, request.name, request.input);
        const updated = { ...note, snapshot: { ...question, text: '  Exact newer note text  ' } };
        const race = beforeCommit(repo, 'ResolveConflict', async (write) => {
          const current = resultValue(await repo.get('tombstone', id))!;
          resultValue(await write({
            writes: [{ kind: 'tombstone', id, data: updated, expectedRev: current.rev }],
          }));
        });
        try {
          await expect(peer.confirm(approval, { kind: 'approve' })).resolves.toMatchObject({
            ok: false, error: { kind: 'conflict', recordId: id },
          });
          expect(resultValue(await repo.get('tombstone', id))?.envelope.data).toMatchObject(updated);
          expect(resultValue(await repo.get('question', question.id))?.conflict).toHaveLength(2);
        } finally {
          race.mockRestore();
        }
      } else {
        const approval = await receipt(peer, request.name, request.input);
        const other = Object.values(state.questions).find((row) => !state.conflicts[row.id])!;
        resultValue(await store.dispatch(store.commandNamed('DeleteQuestion')!, { dealId, questionId: other.id }));
        await expect(peer.confirm(approval, { kind: 'approve' })).resolves.toMatchObject({
          ok: true, value: { kind: 'command' },
        });
        expect(resultValue(await repo.get('tombstone', id))).toBeNull();
        expect(resultValue(await repo.get('tombstone', other.id))).not.toBeNull();
      }
    }, async (options) => {
      seeded = await seedCatalogPortfolio(options);
    });
  },
  processTimeout,
);

test.each(['parent', 'unrelated'] as const)('queued approval after a %s deal edit', async (scope) => {
  let seeded!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { dealId, questionId } = seeded;
    const { store } = host.active()!;
    const peer = createCatalogSession(store, { kind: 'outside' });
    const input = { dealId, questionId };
    if (scope === 'unrelated') {
      resultValue(await store.dispatch(store.commandNamed('CreateDeal')!, { name: 'Other deal', folders: [] }));
    }
    const edited = scope === 'parent' ? dealId
      : Object.keys(store.get().deals).find((id) => id !== dealId)!;
    const preview = resultValue(await peer.dispatch({ name: 'DeleteQuestion', input }));
    if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
    const repo = store.services.repo;
    const transaction = repo.transaction.bind(repo);
    const entered = deferred<void>();
    const release = deferred<void>();
    const blocked = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
      if (tx.writes.some(({ kind }) => kind === 'deal')) {
        entered.resolve();
        await release.promise;
      }
      return transaction(tx);
    });
    try {
      const edit = store.dispatch(store.commandNamed('EditDeal')!, { dealId: edited, name: 'Project Renamed' });
      await entered.promise;
      const approval = peer.confirm(preview.receipt, { kind: 'approve' });
      release.resolve();
      resultValue(await edit);
      const answer = await approval;
      const deletes = resultValue(await repo.list('op')).map(({ envelope }) => Operation.parse(envelope.data))
        .filter(({ command }) => command === 'DeleteQuestion');
      if (scope === 'parent') {
        expect(answer).toMatchObject({
          ok: false, error: { kind: 'conflict', recordId: dealId, current: { name: 'Project Renamed' } },
        });
        expect(deletes).toEqual([]);
        expect(store.get().questions[questionId].text).toBe('Original');
      } else {
        expect(answer).toMatchObject({ ok: true, value: { kind: 'command' } });
        expect(deletes).toHaveLength(1);
        expect(store.get().questions[questionId]).toBeUndefined();
      }
    } finally {
      release.resolve();
      blocked.mockRestore();
    }
  }, async (home) => {
    seeded = await seed(home);
  });
}, processTimeout);


test('list removal refuses a question linked during the write', async () => {
  let seeded!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { dealId, questionId } = seeded;
    const { store, backend } = host.active()!;
    resultValue(await store.dispatch(store.commandNamed('ImportIssuesList')!, {
      dealId, doc: 'list', list: 'Issues.xlsx',
      points: [{ n: '1', text: 'Review the covenant', title: 'Covenant', workstream: 'Legal' }],
    }));
    const [finding] = Object.values(store.get().findings);
    const peer = createCatalogSession(store, { kind: 'outside' });
    const approval = await receipt(peer, 'RemoveIssuesList', { dealId, doc: 'list' });
    const repo = backend.repo;
    const race = beforeCommit(repo, 'RemoveIssuesList', async (write) => {
      const row = resultValue(await repo.get('question', questionId))!;
      const data = { ...Question.parse(row.envelope.data), linkedFinding: finding.id };
      resultValue(await write({ writes: [{ kind: 'question', id: questionId, data, expectedRev: row.rev }] }));
    });
    try {
      await expect(peer.confirm(approval, { kind: 'approve' })).resolves.toMatchObject({
        ok: false, error: { kind: 'conflict', recordId: questionId },
      });
      expect(resultValue(await repo.get('finding', finding.id))?.envelope.data).toMatchObject({ title: 'Covenant' });
      expect(resultValue(await repo.get('question', questionId))?.envelope.data)
        .toMatchObject({ linkedFinding: finding.id });
    } finally {
      race.mockRestore();
    }
  }, async (options) => {
    seeded = await seed(options);
  });
}, processTimeout);

test('guarded approval refuses a different signed-in person before the write', async () => {
  let seeded!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const { dealId, questionId } = seeded;
    const peer = createCatalogSession(store, { kind: 'outside' });
    const approval = await receipt(peer, 'DeleteQuestion', { dealId, questionId });
    const journal = resultValue(await backend.repo.list('op'));
    const session = resultValue(await store.services.session.load());
    const account = vi.spyOn(store.services.session, 'load').mockResolvedValue(
      ok({ ...session, user: { ...session.user, name: 'Second analyst' } }),
    );
    const dispatch = store.dispatchParsed.bind(store);
    const switchAccount = vi.spyOn(store, 'dispatchParsed').mockImplementationOnce(async (...args) => {
      await store['reloadSession']();
      return dispatch(...args);
    });
    try {
      await expect(peer.confirm(approval, { kind: 'approve' })).resolves.toMatchObject({
        ok: false, error: { kind: 'conflict', message: 'Sign-in changed' },
      });
      expect(store.get().user?.name).toBe('Second analyst');
      expect(resultValue(await backend.repo.get('question', questionId))?.envelope.data)
        .toMatchObject({ text: 'Original' });
      expect(resultValue(await backend.repo.list('op'))).toEqual(journal);
    } finally {
      switchAccount.mockRestore();
      account.mockRestore();
    }
  }, async (options) => {
    seeded = await seed(options);
  });
}, processTimeout);

test('queued approval refuses a changed write set after an unrelated edit', async () => {
  let seeded!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const { dealId, questionId } = seeded;
    const otherId = ulidIds.next('q');
    await store.loadDeal(dealId);
    const original = store.get().questions[questionId];
    const repo = backend.repo;
    resultValue(await repo.transaction({
      writes: [{
        kind: 'question', id: otherId, data: { ...original, id: otherId, n: 2, text: 'Unrelated' }, expectedRev: null,
      }],
      index: { dealId, add: [{ kind: 'question', id: otherId }] },
    }));
    await store.retryDeal(dealId);
    const command: typeof EditQuestionField = {
      ...EditQuestionField,
      targets: () => [questionId, otherId],
      // Keep the observation and reserved targets fixed while changing which record the plan writes.
      plan(state, input, context) {
        const target = state.questions[otherId].text === 'Unrelated' ? questionId : otherId;
        return EditQuestionField.plan(state, { ...input, questionId: target }, context);
      },
    };
    const guarded = resultValue(prepareGuardedCommand(store, {
      command, input: { ...seeded, value: 'Approved edit' },
      observe: (state) => ok({ affected: [{
        kind: 'question', id: questionId, rev: state.questions[questionId].rev, label: 'Original',
      }] }),
      shouldConfirm: () => true,
    }));
    const entered = deferred<void>();
    const release = deferred<void>();
    const blocked = beforeCommit(repo, 'EditQuestionField', async () => {
      entered.resolve();
      await release.promise;
    });
    try {
      const edit = store.dispatch(EditQuestionField, {
        dealId, questionId: otherId, field: 'text', value: 'Unrelated edit',
      });
      await entered.promise;
      const approval = guarded.run();
      release.resolve();
      resultValue(await edit);
      await expect(approval).resolves.toMatchObject({ ok: false, error: { kind: 'conflict' } });
      expect(resultValue(await repo.get('question', questionId))?.envelope.data).toMatchObject({ text: 'Original' });
      expect(resultValue(await repo.get('question', otherId))?.envelope.data).toMatchObject({ text: 'Unrelated edit' });
    } finally {
      release.resolve();
      blocked.mockRestore();
    }
  }, async (options) => {
    seeded = await seed(options);
  });
}, processTimeout);
