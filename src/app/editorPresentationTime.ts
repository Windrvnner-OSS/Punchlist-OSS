import type { Store } from './store';
import type { StoreLifetime } from './storeLifetime';
import { realTime } from './storeTime';

type Schedule = (callback: () => void) => () => void;
const presentation = new WeakMap<Store, Schedule>();

export function registerEditorPresentationTime(store: Store, lifetime: StoreLifetime): void {
  presentation.set(store, (finish) => lifetime.after(0, finish));
}

export function deferCompositionEnd(store: Store | null | undefined, finish: () => void): () => void {
  if (!store) return realTime.after(0, finish);
  return presentation.get(store)?.(finish) ?? (() => {});
}
