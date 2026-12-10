import { expect, test, vi } from 'vitest';
import { ok } from '../../src/domain/result';
import { make } from './conversationsKit';
import { runNoticeAction } from './runNoticeAction';

test('Check now retries the refused save, not the check command', async ({ onTestFinished }) => {
  const { store } = make();
  onTestFinished(() => store.quiesce());
  await store.boot();
  let refused = true;
  store.services.ai.checked = async () => ok({
    at: null, offerDeep: null,
    ...(refused ? {
      delivery: { incomplete: true, saves: [{ id: 'save-1', state: 'refused', cause: 'Team folder is full' }] },
    } : {}),
  });
  const retry = vi.fn(async () => {
    refused = false;
    return ok(undefined);
  });
  store.services.ai.retryCheckSave = retry;

  await store.refreshChecked('deal-1');
  const notice = store.get().ui.toasts.find(({ action }) => action?.label === 'Check now');
  expect(notice).toMatchObject({ text: 'Check save refused. Draft kept on this PC.', more: 'Team folder is full' });
  expect(await runNoticeAction(store, notice?.action)).toMatchObject({ ok: true });
  expect(retry).toHaveBeenCalledExactlyOnceWith('deal-1', 'save-1');
  expect(store.get().ui.toasts.some(({ action }) => action?.label === 'Check now')).toBe(false);
});

test('Check now retries a refused journal save and does not retry a claimed effect', async ({ onTestFinished }) => {
  const { store } = make();
  onTestFinished(() => store.quiesce());
  await store.boot();
  const retry = vi.fn(async () => ok(undefined));
  store.services.docs.retryJournalSave = retry;
  store.services.ai.checked = async () => ok({
    at: null, offerDeep: null,
    delivery: {
      incomplete: true,
      saves: [
        { id: 'document-save', state: 'refused', stream: 'journal', cause: 'Team folder is full' },
        { id: 'effect-save', state: 'held', effect: 'attachment-index', cause: 'Prior dispatch could not be proved' },
      ],
    },
  });
  await store.refreshChecked('deal-1');
  const draft = store.get().ui.toasts.find(({ text }) => text.includes('Document save refused'));
  const effect = store.get().ui.toasts.find(({ text }) => text.includes('attachment-index'));
  expect(effect).toMatchObject({ more: 'Prior dispatch could not be proved' });
  expect(effect?.action).toBeUndefined();
  expect(await runNoticeAction(store, draft?.action)).toMatchObject({ ok: true });
  expect(retry).toHaveBeenCalledExactlyOnceWith('deal-1', 'document-save');
});
