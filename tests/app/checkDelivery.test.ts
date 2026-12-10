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
    return ok({ status: 'committed' as const, delivery: { incomplete: false, saves: [] } });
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
  const retry = vi.fn(async () => ok({ status: 'committed' as const, delivery: { incomplete: false, saves: [] } }));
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

test('Check now keeps a pending notice until a later poll confirms it', async ({ onTestFinished }) => {
  const { store } = make();
  onTestFinished(() => store.quiesce());
  await store.boot();
  const delivery = { incomplete: true, saves: [{ id: 'save-1', state: 'checking' as const }] };
  let pending = true;
  store.services.ai.checked = async () => ok({
    at: null, offerDeep: null, delivery: pending ? delivery : undefined,
  });
  const retry = vi.fn(async () => ok({ status: 'pending' as const, delivery }));
  store.services.ai.retryCheckSave = retry;

  await store.refreshChecked('deal-1');
  const notice = store.get().ui.toasts.find(({ action }) => action?.label === 'Check now');
  expect(await runNoticeAction(store, notice?.action)).toMatchObject({ ok: true, keepNotice: true });
  expect(store.get().ui.toasts.some(({ action }) => action?.label === 'Check now')).toBe(true);
  expect(retry).toHaveBeenCalledExactlyOnceWith('deal-1', 'save-1');
  pending = false;
  await store.refreshChecked('deal-1');
  expect(store.get().ui.toasts.some(({ action }) => action?.label === 'Check now')).toBe(false);
});

test('Check now displays the exact effect error returned with a committed save', async ({ onTestFinished }) => {
  const { store } = make();
  onTestFinished(() => store.quiesce());
  await store.boot();
  const cause = 'north model-a: provider receipt read interrupted';
  const delivery = { incomplete: true, saves: [{ id: 'save-1', state: 'refused' as const }] };
  store.services.ai.checked = async () => ok({ at: null, offerDeep: null, delivery });
  const retry = vi.fn(async () => ok({
    status: 'committed' as const,
    delivery: { incomplete: true, saves: [{ id: 'save-1', effect: 'reports', state: 'held' as const, cause }] },
  }));
  store.services.ai.retryCheckSave = retry;
  await store.refreshChecked('deal-1');
  const notice = store.get().ui.toasts.find(({ action }) => action?.label === 'Check now');
  expect(await runNoticeAction(store, notice?.action)).toMatchObject({ ok: true });
  expect(store.get().ui.toasts).toContainEqual(expect.objectContaining({ more: cause }));
  expect(store.get().ui.toasts.some(({ text }) => text.includes('save refused'))).toBe(false);
  expect(retry).toHaveBeenCalledExactlyOnceWith('deal-1', 'save-1');
});

test('a checked refresh replaces pending delivery with a held reports effect', async ({ onTestFinished }) => {
  const { store } = make();
  onTestFinished(() => store.quiesce());
  await store.boot();
  const cause = 'north model-a: provider receipt read interrupted';
  const retry = vi.fn();
  store.services.ai.retryCheckSave = retry;
  store.services.ai.checked = vi.fn()
    .mockResolvedValueOnce(ok({
      at: null, offerDeep: null,
      delivery: { incomplete: true, saves: [{ id: 'save-1', state: 'checking' }] },
    }))
    .mockResolvedValueOnce(ok({
      at: '2026-12-09T00:00:00Z', offerDeep: null,
      delivery: { incomplete: true, saves: [{ id: 'save-1', state: 'held', effect: 'reports', cause }] },
    }));
  await store.refreshChecked('deal-1');
  expect(store.get().ui.toasts).toContainEqual(expect.objectContaining({
    text: 'Checking delivery. Draft kept on this PC.', action: expect.objectContaining({ label: 'Check now' }),
  }));
  await store.refreshChecked('deal-1');
  expect(store.get().ui.toasts).toContainEqual(expect.objectContaining({
    text: 'Saved follow-up reports is held.', more: cause,
  }));
  expect(store.get().ui.toasts.some(({ action }) => action?.label === 'Check now')).toBe(false);
  expect(retry).not.toHaveBeenCalled();
});
