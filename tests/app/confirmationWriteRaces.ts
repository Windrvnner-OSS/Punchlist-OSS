import { expect, test, vi } from 'vitest';
import { entryId } from '../../src/app/commands/keptVersions';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { Finding, Operation, Question, Tombstone } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import type { Repository, Transaction } from '../../src/ports';
import { seedCatalogPortfolio, withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { deferred, seed } from '../desktop/hostLifecycleHarness';

type Session = ReturnType<typeof createCatalogSession>;

async function receipt(peer: Session, name: string, input: object) {
  const preview = resultValue(await peer.dispatch({ name, input }));
  if (preview.kind !== 'confirmation') throw new Error('Expected confirmation');
  return preview.receipt;
}

function beforeCommit(repo: Repository, command: string, inject: (write: Repository['transaction']) => Promise<void>) {
  const transact = repo.transaction.bind(repo);
  return vi.spyOn(repo, 'transaction').mockImplementation(async (tx: Transaction) => {
    const settling = tx.writes.some(({ kind, data }) => {
      const operation = data as Operation | undefined;
      return kind === 'op' && operation?.command === command && operation.state === 'succeeded';
    });
    if (settling) await inject(transact);
    return transact(tx);
  });
}

test.each(['DeleteFinding', 'RemoveIssuesList'] as const)(
  '$name preserves a concurrently edited finding',
  async (name) => {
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
          .toMatchObject({ title: 'Concurrent edit' });
      } finally {
        race.mockRestore();
      }
    }, async (options) => {
      input = await seed(options);
    });
  },
);

test('conflict selection rejects a new head', async () => {
  let seeded!: Awaited<ReturnType<typeof seedCatalogPortfolio>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const { dealId } = seeded;
    await store.loadDeal(dealId);
    const conflict = Object.values(store.get().conflicts).find(({ kind }) => kind === 'question')!;
    const { id } = conflict;
    const client = createCatalogSession(store, { kind: 'desktop' });
    const approval = await receipt(client, 'ResolveConflict', { dealId, recordId: id, keep: conflict.versions[0].id });
    const repo = backend.repo;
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
    } finally {
      race.mockRestore();
    }
  }, async (options) => {
    seeded = await seedCatalogPortfolio(options);
  });
});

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
        const updated = { ...note, snapshot: { ...question, text: '  Exact newer note text  ' } };
        const current = resultValue(await repo.get('tombstone', id))!;
        resultValue(await repo.transaction({
          writes: [{ kind: 'tombstone', id, data: updated, expectedRev: current.rev }],
        }));
        const outcome = await peer.dispatch(request);
        const answer = outcome.ok && outcome.value.kind === 'confirmation'
          ? await peer.confirm(outcome.value.receipt, { kind: 'approve' })
          : outcome;
        expect(resultValue(await repo.get('tombstone', id))?.envelope.data).toMatchObject(updated);
        expect(answer).toMatchObject({ ok: false, error: { kind: 'conflict' } });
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
});

