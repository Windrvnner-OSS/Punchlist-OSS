import { fail, rejected } from '../domain/result';
import { settled } from './settled';
import { windowCatalog } from './windowCatalog';
import type { ConfirmationAnswer } from './actionConfirmation';
import type { Store } from './store';

// #1739: Capture the repository's observation once, when the first confirmation starts.
export async function requireDeleteObservation(store: Store, dealId: string) {
  const repo = store.services.repo;
  return repo.seen ? settled(() => repo.seen!(dealId))
    : fail(rejected('This folder cannot observe the deal before deleting it'));
}

const deletionOpenings = new WeakMap<Store, object>();

export async function openDeleteDeal(store: Store, dealId: string, draft = { typed: '', error: '' }) {
  const catalog = windowCatalog(store);
  const previous = store.get().ui.deleteDeal?.receipt;
  if (previous && catalog.hasReceipt(previous)) void catalog.confirm(previous, { kind: 'cancel' });
  const opening = { dealId, typed: draft.typed, error: draft.error };
  deletionOpenings.set(store, opening);
  store.ui({ deleteDeal: opening });
  const result = await catalog.dispatch({ name: 'DeleteDeal', input: { dealId } });
  const dialog = store.get().ui.deleteDeal;
  const current = deletionOpenings.get(store) === opening && dialog?.dealId === dealId;
  if (!result.ok) {
    if (!current) return;
    store.ui({ deleteDeal: null });
    store.toast(result.error.message, 'warn', undefined, false, undefined, undefined, [dealId]);
    return;
  }
  if (result.value.kind !== 'confirmation') return;
  if (!current || dialog.receipt) {
    await catalog.confirm(result.value.receipt, { kind: 'cancel' });
    return;
  }
  store.ui({ deleteDeal: { ...dialog, receipt: result.value.receipt } });
}

// #1739: A consumed receipt requires both confirmations again, with a fresh repository observation.
export async function confirmDeleteDeal(
  store: Store, receipt: string, answer: Exclude<ConfirmationAnswer, { kind: 'cancel' }>,
): Promise<boolean> {
  const catalog = windowCatalog(store);
  const dialog = store.get().ui.deleteDeal;
  if (dialog?.receipt !== receipt || dialog.busy) return false;
  store.ui({ deleteDeal: { ...dialog, busy: true } });
  const result = await catalog.confirm(receipt, answer);
  const current = store.get().ui.deleteDeal;
  if (current?.receipt !== receipt) {
    if (result.ok && result.value.kind === 'confirmation') {
      await catalog.confirm(result.value.receipt, { kind: 'cancel' });
    }
    return false;
  }
  if (!result.ok) {
    const { message } = result.error;
    if (catalog.hasReceipt(receipt)) {
      store.ui({ deleteDeal: { ...current, busy: false, error: message } });
    } else {
      await openDeleteDeal(store, current.dealId, { typed: current.typed, error: message });
    }
    return false;
  }
  if (result.value.kind === 'confirmation') {
    store.ui({ deleteDeal: { ...current, receipt: result.value.receipt, sure: true, busy: false, error: '' } });
    return false;
  }
  store.ui({ deleteDeal: null });
  return result.value.kind === 'command';
}
