/**
 * Reading a piece's look (#1553): the fast model's first answer on an item, which leads every check but a deep one.
 */
import type { PieceFacts, LookedItem } from './rounds';

/**
 * Whether a look leaves an item as an open gap: the look says gap, or the item was a recorded gap and the look could
 * not say. Every check rechecks an open gap with the standard model; it is never left to the sample.
 */
export function isOpenGap(look: NonNullable<PieceFacts['look']>): boolean {
  return look.same && (look.result === 'gap' || (look.result === 'weak' && look.was === 'gap'));
}

/**
 * Whether the sample draws from a piece's look: an ok the fast model agreed with (a held or weak look is not a pass,
 * and an open gap is always rechecked, so it is not sampled). Only the look decides, so the sample is the same on
 * every PC and does not change as results arrive.
 */
export function inPool(known: PieceFacts): boolean {
  const look = known.look;
  return !!look && look.same && look.result !== 'weak' && look.result !== 'held' && !isOpenGap(look);
}

/** what a look said, in the words of the log: nothing at all (the fast model could not be had) is a weak look */
export function lookResult(now: string | undefined): LookedItem['result'] {
  if (now === 'none') return 'gap';
  return now === 'ok' || now === 'finding' || now === 'held' ? now : 'weak';
}

/**
 * Whether a look agrees with what is recorded. With a recorded ok or gap, it agrees when it says the same, and a weak
 * look leaves the record as it was. With nothing recorded at all (a new item), an ok is a pass, to be sampled, and a
 * gap is a pass that is always rechecked.
 * Anything else is flagged for the standard model, and a recorded finding or unsettled result is never replaced on the
 * fast model's word alone.
 */
export function lookSame(
  was: 'ok' | 'gap' | 'finding' | 'unsettled' | undefined,
  isNew: boolean,
  result: LookedItem['result'],
): boolean {
  if (was === 'ok' || was === 'gap') return result === 'weak' || result === was;
  return isNew && (result === 'ok' || result === 'gap');
}

/** what a sampled item was recorded as before it was settled again: the recorded result, or what the look passed */
export function lookBefore(known: PieceFacts | undefined): 'ok' | 'gap' | undefined {
  const look = known?.look;
  if (!look) return undefined;
  if (look.was === 'ok' || look.was === 'gap') return look.was;
  return look.result === 'ok' || look.result === 'gap' ? look.result : undefined;
}
