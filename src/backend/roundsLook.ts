/**
 * Reading a piece's look (#1553): the fast model's first answer on an item, which leads every check but a deep one.
 */
import type { PieceFacts, LookedItem } from './rounds';

/**
 * Whether the sample draws from a piece's look: a pass or a gap the fast model agreed with, as the quick check always
 * did (a held or weak look is not a pass). Only the look decides, so the sample is the same on every PC and does not
 * change as results arrive.
 */
export function inPool(known: PieceFacts): boolean {
  const look = known.look;
  return !!look && look.same && look.result !== 'weak' && look.result !== 'held';
}

/** what a look said, in the words of the log: nothing at all (the fast model could not be had) is a weak look */
export function lookResult(now: string | undefined): LookedItem['result'] {
  if (now === 'none') return 'gap';
  return now === 'ok' || now === 'finding' || now === 'held' ? now : 'weak';
}

/**
 * Whether a look agrees with what is recorded. With a recorded ok or gap, it agrees when it says the same, and a weak
 * look leaves the record as it was. With nothing recorded at all (a new item), an ok or a gap is a pass, to be sampled.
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
