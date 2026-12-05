import { expect, it, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { EditDeal } from '../../src/app/commands/deals';
import { bindFolderRuntime } from '../../src/app/folderReplacement';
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
  const folder = '/other/Punchlist';
  const status = { path: folder, found: [], suggested: null };
  const use = vi.fn(async () => {
    active = false;
    return ok(status);
  });
  const get = vi.fn(async () => fail({ kind: 'unreachable', message: 'Window replaced' }));
  store.services.place = { get, use };
  const window = createCatalogSession(store, { kind: 'desktop', window: true });
  const switching = window.dispatch({ name: 'TeamFolder', input: { folder } });
  expect(use).not.toHaveBeenCalled();
  release.resolve();
  expect(await writing).toMatchObject({ ok: true });
  expect(await switching).toEqual(ok({ kind: 'action', data: status }));
  expect(get).not.toHaveBeenCalled();
  window.dispose();
  expect(store.get().deals[dealId].counterparty).toBe('Still on the original folder');
});
