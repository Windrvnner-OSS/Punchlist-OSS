// A screen that only needs the Store's timers and clock (#1407): the real ones, which follow vi.useFakeTimers.
import type { ComponentChildren } from 'preact';
import type { Store } from '../../src/app/store';
import { StoreContext } from '../../src/ui/hooks';
import { realTime } from '../../src/app/storeTime';

export function WithTime({ children }: { children: ComponentChildren }) {
  return <StoreContext.Provider value={realTime as unknown as Store}>{children}</StoreContext.Provider>;
}
