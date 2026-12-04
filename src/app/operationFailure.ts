import type { Failure } from '../domain/result';
import type { Command } from './command';
import { commandLabel } from './commandLabels';
import type { Store } from './store';

type FailureOptions = {
  again?: Failure['kind'];
  quiet?: boolean;
  keep?: boolean;
  noRetry?: boolean;
  retryApproved?: boolean;
  quietRefusal?: (failure: Failure) => boolean;
};
type Intent = { label: string; intentId: string };
type FailureActions = {
  offline(): void;
  field: boolean;
  retryDraft(): Intent;
  retry(): Intent;
  reload(): Intent;
};

// #1739: Failure notices choose an admitted intent. Callers still control which refusals they report themselves.
export function showOperationFailure(
  store: Store, error: Failure, command: Command<any>, input: unknown, opts: FailureOptions, actions: FailureActions,
) {
  // A waiting draft repeats a notice only when the cause changes.
  if (opts.again === error.kind) return;
  if (error.kind === 'unreachable') actions.offline();
  if (opts.quietRefusal?.(error)) return;
  if (error.kind === 'storageFull') {
    showStorageFailure(store, command.name, input, opts.keep, actions);
    return;
  }
  if (opts.quiet) return;
  const conflict = error.kind === 'conflict';
  if (opts.noRetry) {
    store.toast(conflict ? 'Changed elsewhere — not saved' : `Couldn’t save: ${error.message}`, 'warn');
    return;
  }
  const text = conflict ? 'Changed elsewhere — not saved ·' : 'Couldn’t save ·';
  store.toast(text, 'warn', conflict ? actions.reload() : actions.retry(),
    false, opts.retryApproved ? error.message : undefined);
}

function showStorageFailure(
  store: Store, name: string, input: unknown, kept: boolean | undefined, actions: FailureActions,
) {
  if (kept) {
    store.toast('Draft not saved: storage is full ·', 'warn', actions.retryDraft(), true);
    return;
  }
  const text = actions.field
    ? 'Not saved: storage is full. Free some space, then retry the fields marked Not saved.'
    : `${commandLabel(name, input)}: not saved, storage is full. Free some space, then try again.`;
  store.toast(text, 'warn', undefined, true);
}
