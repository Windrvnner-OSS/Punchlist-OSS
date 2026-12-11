import { expect, test } from 'vitest';
import { mergeStopSignals } from '../../src/domain/stopSignals';

type Slot = 'absent' | 'live' | 'aborted';
const states: Slot[] = ['absent', 'live', 'aborted'];
const combinations = Array.from({ length: 3 ** 5 }, (_, index) =>
  Array.from({ length: 5 }, (_, slot) => states[Math.floor(index / 3 ** slot) % 3]));

function mergeSlots(slots: Slot[]) {
  const controllers = slots.map((slot, index) => {
    if (slot === 'absent') return undefined;
    const controller = new AbortController();
    if (slot === 'aborted') controller.abort(new Error(`Already stopped at slot ${index}`));
    return controller;
  });
  return {
    merged: mergeStopSignals(...controllers.map((controller) => controller?.signal)),
    present: controllers.filter((controller) => controller !== undefined),
  };
}

test.each(combinations.map((slots) => ({ slots, label: slots.join(', ') })))('merges $label', ({ slots }) => {
  const { merged, present } = mergeSlots(slots);
  if (present.length < 2) {
    expect(merged).toBe(present[0]?.signal);
    return;
  }

  const alreadyStopped = present.find(({ signal }) => signal.aborted);
  if (alreadyStopped) {
    expect(merged?.reason).toBe(alreadyStopped.signal.reason);
    return;
  }

  for (const first of present.keys()) {
    const { merged: live, present: inputs } = mergeSlots(slots);
    expect(live?.aborted).toBe(false);
    const reason = new Error('First stop');
    inputs[first].abort(reason);
    expect(live?.reason).toBe(reason);
    for (const input of inputs) {
      if (input !== inputs[first]) input.abort(new Error('Later stop'));
    }
    expect(live?.reason).toBe(reason);
  }
});

test('returns no signal without arguments', () => {
  expect(mergeStopSignals()).toBeUndefined();
});

test('composes repeated references as multiple inputs', () => {
  const source = new AbortController();
  const merged = mergeStopSignals(source.signal, undefined, source.signal);
  expect(merged).not.toBe(source.signal);
  const reason = new Error('Source stopped');
  source.abort(reason);
  expect(merged?.reason).toBe(reason);
});
