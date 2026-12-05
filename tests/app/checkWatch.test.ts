// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { watchChecks } from '../../src/app/checkWatch';
import { initialState, type State } from '../../src/app/state';
import { scaleMemoInput } from '../fixtures/memoScale';

const dealId = scaleMemoInput.deal.id;
const idle = { at: null, offerDeep: null };
const busy = { ...idle, busy: 'quick' } as const;
const shared = { ...idle, checking: { with: [{ who: 'adoe', pc: 'Office PC', same: false }], quiet: [] } };

function checkStore(check: State['checks'][string] = idle, known = true) {
  const state = initialState();
  if (known) state.deals[dealId] = scaleMemoInput.deal;
  state.checks[dealId] = check;
  let listener: ((state: State) => void) | undefined;
  const refreshChecked = vi.fn(async () => {});
  const store = {
    get: () => state,
    refreshChecked,
    repeat: (ms: number, fn: () => unknown) => {
      const timer = setInterval(fn, ms);
      return () => clearInterval(timer);
    },
    subscribe(update: (state: State) => void) {
      listener = update;
      return () => { listener = undefined; };
    },
  };
  const change = (next: State['checks'][string]) => {
    state.checks[dealId] = next;
    listener?.(state);
  };
  return { store, change, refreshChecked };
}

afterEach(() => vi.useRealTimers());

it('reads the check every three seconds while it runs and stops when it ends, with no window', () => {
  vi.useFakeTimers();
  const { store, change, refreshChecked } = checkStore(busy);
  const stop = watchChecks(store);
  vi.advanceTimersByTime(2999);
  expect(refreshChecked).not.toHaveBeenCalled();
  vi.advanceTimersByTime(3001);
  expect(refreshChecked.mock.calls).toEqual([[dealId], [dealId]]);
  change(idle);
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(9000);
  expect(refreshChecked).toHaveBeenCalledTimes(2);
  stop();
});

it('follows a shared check, and stops everything when stopped', () => {
  vi.useFakeTimers();
  const { store, change, refreshChecked } = checkStore();
  const stop = watchChecks(store);
  vi.advanceTimersByTime(9000);
  expect(refreshChecked).not.toHaveBeenCalled();
  change(shared);
  vi.advanceTimersByTime(3000);
  expect(refreshChecked).toHaveBeenCalledWith(dealId);
  stop();
  change(busy);
  vi.advanceTimersByTime(9000);
  expect(refreshChecked).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('does not read the check of a deal the app no longer has', () => {
  vi.useFakeTimers();
  const { store, refreshChecked } = checkStore(busy, false);
  const stop = watchChecks(store);
  vi.advanceTimersByTime(9000);
  expect(refreshChecked).not.toHaveBeenCalled();
  stop();
});
