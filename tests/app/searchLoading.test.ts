// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { loadAllForSearch } from '../../src/app/search';
import { fail } from '../../src/domain/result';
import { recoveryApp, recoveryDeal } from './recoveryKit';

it('reports that search is incomplete when a deal could not be read', async () => {
  const app = recoveryApp();
  try {
    await recoveryDeal(app);
    const reopened = recoveryApp(app.saved);
    try {
      await reopened.store.boot();
      const list = reopened.repo.list.bind(reopened.repo);
      vi.spyOn(reopened.repo, 'list').mockImplementation((kind, dealId) => kind === 'question'
        ? Promise.resolve(fail({ kind: 'failed', message: 'Questions unavailable' })) : list(kind, dealId));
      await loadAllForSearch(reopened.store);
      const toasts = reopened.store.get().ui.toasts;
      expect(toasts.at(-1)?.text).toBe('Search is incomplete because some records could not be read.');
    } finally {
      reopened.store.closing();
      await reopened.repo.close();
    }
  } finally {
    app.store.closing();
    await app.repo.close();
  }
});
