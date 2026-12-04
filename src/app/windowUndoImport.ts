import { fail, ok, rejected, type Result } from '../domain/result';
import type { ConfirmationRegistry } from './actionConfirmation';
import { UndoLastImport, undoLastImportPlan } from './commands/importQuestions';
import type { ActionOutcome } from './dispatchCatalog';
import type { Store } from './store';
import { watchWindowDialog } from './windowDialogReceipt';

export type UndoImportDialog = {
  kind: 'undoImport'; dealId: string;
} & ({ receipt: string; removed: number; restored: number; named: number[] } | { error: string });

export function previewWindowUndoImport(
  store: Store, dealId: string, confirmations: ConfirmationRegistry,
): Result<ActionOutcome> {
  const plan = undoLastImportPlan(store.get(), dealId);
  if (!plan.ok) {
    store.ui({ dialog: { kind: 'undoImport', dealId, error: plan.error.message } });
    return ok({ kind: 'action', data: null });
  }
  const { op, removed, restored, named } = plan.value;
  const actor = store.get().user?.name;
  let close = () => {};
  const receipt = confirmations.publish('approve', [], async () => {
    close();
    // #1739: Re-plan against current revisions, but only for the import that the receipt names.
    const admit = () => confirmations.live() && actor === store.get().user?.name
      ? undefined : fail(rejected('The import confirmation is no longer available'));
    const result = await store.dispatch(UndoLastImport, { dealId, importId: op.id }, { admit });
    return result.ok ? ok({ kind: 'command', ...result.value }) : result;
  }, { removed, restored, named }, undefined, () => close());
  if (!receipt.ok) return receipt;
  close = watchWindowDialog(store, confirmations, receipt.value.receipt, () => store.get().user?.name === actor);
  store.ui({ dialog: { kind: 'undoImport', dealId, receipt: receipt.value.receipt, removed, restored, named } });
  return receipt;
}
