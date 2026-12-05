// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { localChangeNotice } from '../../src/app/localSettings';
import { ok } from '../../src/domain/result';
import { createNoticeIntent, noticeActions } from '../../src/app/undoNotice';
import { retireWindowCatalog, windowCatalog } from '../../src/app/windowCatalog';
import { make } from './conversationsKit';

test('a preference Retry carries only an intent ID and runs while signed out', async () => {
  const { store } = make();
  await store.boot();
  vi.spyOn(store, 'readOnly').mockReturnValue('Sign in first');
  const retry = vi.fn(() => ok(undefined));
  const catalog = windowCatalog(store);
  localChangeNotice(store, 'Could not save preference.', { kind: 'failed', message: 'Disk full' }, retry);
  try {
    const notice = store.get().ui.toasts.at(-1)!;
    expect(notice.action).toEqual({ label: 'Retry', intentId: expect.any(String) });
    await noticeActions(store, catalog).run(notice);
    expect(retry).toHaveBeenCalledTimes(1);
  } finally {
    retireWindowCatalog(store);
    await store.quiesce();
  }
});

test('a gated background action keeps its intent and metadata after signed-out reissue', async () => {
  const { store } = make();
  await store.boot();
  const catalog = windowCatalog(store);
  const work = vi.fn(async () => ok({ kind: 'action' as const, data: null }));
  const action = createNoticeIntent(store, 'Retry Now', 'modelService', work);
  const status = vi.spyOn(store, 'readOnly').mockReturnValue('Sign in first');
  store.toast('Background work paused', 'warn', action, false, 'Details', 'Background', ['deal']);
  try {
    const notice = store.get().ui.toasts.at(-1)!;
    await noticeActions(store, catalog).run(notice);
    expect(work).not.toHaveBeenCalled();
    const replacements = store.get().ui.toasts.filter(({ action }) => action?.intentId === notice.action?.intentId);
    expect(replacements).toEqual([expect.objectContaining({
      action: notice.action, sticky: true, more: 'Details', cut: 'Background', dealIds: ['deal'],
    })]);
    status.mockReturnValue(null);
    await noticeActions(store, catalog).dismiss(replacements[0]);
    expect(await catalog.dispatch({ name: 'RunNotice', input: { intentId: action.intentId } })).toMatchObject({
      ok: false,
    });
    expect(work).not.toHaveBeenCalled();
  } finally {
    retireWindowCatalog(store);
    await store.quiesce();
  }
});

test('a startup Reload intent is still usable once the window has booted', async () => {
  const { store } = make();
  const reload = vi.fn();
  const action = store.localNotice('Reload', () => ok({ kind: 'reloadWindow' }), 'window');
  store.toast('The startup settings could not be read', 'warn', action, 'stays');
  const notice = store.get().ui.toasts.at(-1)!;
  const catalog = windowCatalog(store);
  try {
    await store.boot();
    await noticeActions(store, catalog).run(notice, reload);
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    retireWindowCatalog(store);
    await store.quiesce();
  }
});
