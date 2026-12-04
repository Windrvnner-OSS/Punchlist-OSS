import type { ConfirmationRegistry } from './actionConfirmation';
import type { Store } from './store';

// #1739: Closing or replacing a window dialog retires its receipt even without a mounted view.
export function watchWindowDialog(
  store: Store, confirmations: ConfirmationRegistry, receipt: string, current = () => true,
) {
  const ownsDialog = () => {
    const dialog = store.get().ui.dialog;
    return !!dialog && 'receipt' in dialog && dialog.receipt === receipt;
  };
  const cancel = () => { void confirmations.confirm(receipt, { kind: 'cancel' }); };
  const unsubscribe = store.subscribe(() => {
    if (!ownsDialog() || !current()) cancel();
  });
  const release = store.lifetime.own(cancel);
  return () => {
    unsubscribe();
    release();
    if (ownsDialog()) store.ui({ dialog: null });
  };
}
