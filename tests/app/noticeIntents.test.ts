// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { localChangeNotice } from '../../src/app/localSettings';
import { noticeIntentsFor } from '../../src/app/noticeIntents';
import { ok } from '../../src/domain/result';
import { make } from './conversationsKit';
import { runIntent } from './runNoticeAction';

test('a preference Retry carries only an intent ID and runs while signed out', async ({ onTestFinished }) => {
  const { store } = make();
  onTestFinished(() => store.quiesce());
  await store.boot();
  vi.spyOn(store, 'readOnly').mockReturnValue('Sign in first');
  const retry = vi.fn(() => ok(undefined));
  localChangeNotice(store, 'Could not save preference.', { kind: 'failed', message: 'Disk full' }, retry);

  const { action } = store.get().ui.toasts.at(-1)!;
  expect(action).toEqual({ label: 'Retry', intentId: expect.any(String) });
  await expect(runIntent(store, action?.intentId)).resolves.toMatchObject({ ok: true });
  expect(retry).toHaveBeenCalledTimes(1);
});

test('a model retry keeps its intent and metadata while signed out', async ({ onTestFinished }) => {
  const { store } = make();
  onTestFinished(() => store.quiesce());
  await store.boot();
  const work = vi.fn(async () => ok({ kind: 'action' as const, data: null }));
  const action = noticeIntentsFor(store).create('Retry Now', 'modelService', work);
  const status = vi.spyOn(store, 'readOnly').mockReturnValue('Sign in first');
  store.toast('Background work paused', 'warn', action, false, 'Details', 'Background', ['deal']);

  await expect(runIntent(store, action.intentId)).resolves.toMatchObject({ ok: false, keepNotice: true });
  expect(work).not.toHaveBeenCalled();
  const replacements = store.get().ui.toasts.filter((notice) => notice.action?.intentId === action.intentId);
  expect(replacements).toEqual([expect.objectContaining({
    action, sticky: true, more: 'Details', cut: 'Background', dealIds: ['deal'],
  })]);

  status.mockReturnValue(null);
  store.dismissToast(replacements[0].id);
  await expect(runIntent(store, action.intentId)).resolves.toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(work).not.toHaveBeenCalled();
});
