import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { Question } from '../../src/domain/model';
import { resultValue } from '../../src/domain/result';
import { withCatalogHost } from '../desktop/dispatchCatalogFixture';
import { processTimeout, seed } from '../desktop/hostLifecycleHarness';

test.each(['typeDealName', 'deleteFinal'] as const)('deal deletion preserves a local edit before %s', async (stage) => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const { dealId, questionId } = input;
    const desktop = createCatalogSession(store, { kind: 'desktop' });
    const outside = createCatalogSession(store, { kind: 'outside' });
    const requested = resultValue(await desktop.dispatch({ name: 'DeleteDeal', input: { dealId } }));
    if (requested.kind !== 'confirmation') throw new Error('Expected confirmation');
    const typeName = { kind: 'typeName', name: 'Project Journal fixture' } as const;
    const next = stage === 'deleteFinal' ? resultValue(await desktop.confirm(requested.receipt, typeName)) : requested;
    if (next.kind !== 'confirmation') throw new Error('Expected confirmation');
    const response = '  Signed originals are held in escrow.  ';
    resultValue(await outside.dispatch({ name: 'SetResponse', input: { dealId, questionId, response } }));
    const answer = stage === 'deleteFinal' ? { kind: 'approve' as const } : typeName;
    await expect(desktop.confirm(next.receipt, answer)).resolves.toMatchObject({
      ok: false, error: { kind: 'conflict', recordId: dealId },
    });
    expect(resultValue(await backend.repo.get('question', questionId))?.envelope.data).toMatchObject({ response });
  }, async (options) => {
    input = await seed(options);
  });
}, processTimeout);

test('deal deletion refuses local work that arrives after the journal is pending', async () => {
  let input!: Awaited<ReturnType<typeof seed>>;
  await withCatalogHost(async (host) => {
    const { store, backend } = host.active()!;
    const { dealId, questionId } = input;
    const peer = createCatalogSession(store, { kind: 'desktop' });
    const typed = resultValue(await peer.dispatch({ name: 'DeleteDeal', input: { dealId } }));
    if (typed.kind !== 'confirmation') throw new Error('Expected confirmation');
    const final = resultValue(await peer.confirm(typed.receipt, { kind: 'typeName', name: 'Project Journal fixture' }));
    if (final.kind !== 'confirmation') throw new Error('Expected final confirmation');
    const repo = backend.repo;
    const transact = repo.transaction.bind(repo);
    const response = '  An edit written during the transaction  ';
    const race = vi.spyOn(repo, 'transaction').mockImplementation(async (tx) => {
      if (tx.purgeDeal === dealId) {
        const row = resultValue(await repo.get('question', questionId))!;
        const data = { ...Question.parse(row.envelope.data), response };
        resultValue(await transact({ writes: [{ kind: 'question', id: questionId, data, expectedRev: row.rev }] }));
      }
      return transact(tx);
    });
    try {
      await expect(peer.confirm(final.receipt, { kind: 'approve' })).resolves.toMatchObject({
        ok: false, error: { kind: 'conflict', recordId: dealId },
      });
      expect(resultValue(await repo.get('question', questionId))?.envelope.data).toMatchObject({ response });
    } finally {
      race.mockRestore();
    }
  }, async (options) => { input = await seed(options); });
}, processTimeout);
