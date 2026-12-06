import type { Plan } from './command';
import type { State, Toast } from './state';

/** Withdraw earlier Undo actions for deleted records or deals while leaving their notices visible. */
export function withdrawRemovedUndo(state: State, removes: Plan['removes']): Toast[] | undefined {
  const removed = new Set((removes ?? []).map(({ id }) => id));
  if (!removed.size) return;
  return state.ui.toasts.map((toast) => {
    const op = toast.action?.opId ? state.ops[toast.action.opId] : undefined;
    if (!op) return toast;
    const targets = [...op.targets, ...Object.keys(op.resultRevs ?? {})];
    const dealId = (op.input as { dealId?: string } | undefined)?.dealId ?? '';
    return targets.some((id) => removed.has(id)) || removed.has(dealId) ? { ...toast, action: undefined } : toast;
  });
}
