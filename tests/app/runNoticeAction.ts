import type { ToastAction } from '../../src/app/state';
import type { Store } from '../../src/app/store';

export function runNoticeAction(store: Store, action: ToastAction | undefined) {
  if (!action?.intentId) throw new Error('Expected a notice intent');
  return runIntent(store, action.intentId);
}

// Exercise retained retry logic at the Store boundary when a failure has not produced a public operation ID.
export function runIntent(store: Store, intentId: string | undefined) {
  if (!intentId) throw new Error('Expected a notice intent');
  return store.runNotice(intentId, async (opId) => {
    const result = await store.retryOp(opId);
    return result.ok ? { ok: true, value: { kind: 'command', ...result.value } } : result;
  }, () => !store.quiescing);
}
