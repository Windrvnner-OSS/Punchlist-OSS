import { causeOf } from './aiFailure';
import type { Compare, LostItems } from './sameSplit';
import { currentStopSignal } from './signInToken';
import { stopCut } from './stopCut';
import { pullParts } from './workerFanIn';

/** Keep the unasked comparison places when admission ends early (#2009). */
export function loseUnaskedComparisons(lost: LostItems, parts: Compare[], stopped: 'unreachable' | 'failed' | null) {
  const signal = currentStopSignal();
  if (!stopped && !signal?.aborted) return;
  const cause = signal?.aborted ? causeOf(stopCut(undefined, signal.reason)) : undefined;
  for (const part of parts) lost.lose(part.mine, stopped ?? 'unreachable', cause);
}

export async function allAsked<T>(parts: T[], ask: (part: T) => Promise<boolean>) {
  let whole = true;
  const started = await pullParts(parts, async (part) => {
    whole = (await ask(part)) && whole;
  }, () => whole);
  return whole && started === parts.length;
}
