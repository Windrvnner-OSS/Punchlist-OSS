import type { Store } from './store';
import type { StoreLifetime } from './storeLifetime';
import { realTime } from './storeTime';

type Schedule = (callback: () => void) => () => void;
const presentation = new WeakMap<Store, { compositionEnd: Schedule; researchElapsed: Schedule }>();

export function registerEditorPresentationTime(store: Store, lifetime: StoreLifetime): void {
  presentation.set(store, {
    compositionEnd: (finish) => lifetime.after(0, finish),
    researchElapsed: (tick) => lifetime.repeat(1000, tick),
  });
}

export function deferCompositionEnd(store: Store | null | undefined, finish: () => void): () => void {
  if (!store) return realTime.after(0, finish);
  return presentation.get(store)?.compositionEnd(finish) ?? (() => {});
}

export function watchResearchElapsed(store: Store, tick: () => void): () => void {
  return presentation.get(store)?.researchElapsed(tick) ?? (() => {});
}
