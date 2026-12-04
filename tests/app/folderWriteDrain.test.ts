import { expect, it, vi } from 'vitest';
import { EditDeal } from '../../src/app/commands/deals';
import { bindFolderRuntime, replaceWindowFolder } from '../../src/app/folderReplacement';
import { fail, ok } from '../../src/domain/result';
import { deferred } from '../desktop/hostLifecycleHarness';
import { emptyDeal, make } from './dealKit';

it('drains a command between its pending journal receipt and record write before using another folder', async () => {
  const fixture = make();
  const { store, repo } = fixture;
  const dealId = await emptyDeal(fixture);
  let active = true;
  bindFolderRuntime(store, { active: () => active, checkpoint: () => true, freeze: vi.fn() });
  const journal = deferred<void>();
  const release = deferred<void>();
  const transact = repo.transaction.bind(repo);
  vi.spyOn(repo, 'transaction').mockImplementation(async (transaction) => {
    if (!active) return fail({ kind: 'unreachable', message: 'Folder changed' });
    const receipt = await transact(transaction);
    const pending = transaction.writes.some(({ kind, data }) =>
      kind === 'op' && (data as { state?: string }).state === 'pending');
    if (pending) {
      journal.resolve();
      await release.promise;
    }
    return receipt;
  });

  const writing = store.dispatch(EditDeal, { dealId, counterparty: 'Still on the original folder' });
  await journal.promise;
  const switching = replaceWindowFolder(store, async () => {
    active = false;
    return ok(undefined);
  });
  release.resolve();
  expect(await writing).toMatchObject({ ok: true });
  expect(await switching).toMatchObject({ ok: true });
  expect(store.get().deals[dealId].counterparty).toBe('Still on the original folder');
});
