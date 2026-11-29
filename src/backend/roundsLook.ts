/**
 * Reading a piece's look (#1553): the fast model's first answer on an item, which leads every check but a deep one.
 * A `glanced` line, written by an older build, still counts as a look (without documents).
 */
import type { PieceFacts, LookedItem } from './rounds';

export type Look = NonNullable<PieceFacts['look']>;

/** the look a piece has: a `looked` line's, or an older build's `glanced` line, read as what it said */
export function lookOf(known: PieceFacts): Look | undefined {
  if (known.look) return known.look;
  const old = known.glance;
  if (!old) return undefined;
  const result: LookedItem['result'] = !old.same ? 'weak' : old.was === 'gap' ? 'gap' : 'ok';
  return { result, same: old.same, was: old.was, docs: [], pc: old.pc };
}

/**
 * Whether the sample draws from a piece's look: a pass or a gap the fast model agreed with, as the quick check always
 * did (a held or weak look is not a pass). A look that another PC's check already settled is left out, so a late look
 * from the lower PC id does not put the item in the sample again.
 */
export function inPool(known: PieceFacts): boolean {
  const look = lookOf(known);
  if (!look || !look.same || look.result === 'weak' || look.result === 'held') return false;
  return !known.result || known.result.pc === look.pc;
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
export function lookSame(was: 'ok' | 'gap' | 'finding' | 'unsettled' | undefined, isNew: boolean, result: LookedItem['result']): boolean {
  if (was === 'ok' || was === 'gap') return result === 'weak' || result === was;
  return isNew && (result === 'ok' || result === 'gap');
}

/** what a sampled item was recorded as before it was settled again: the look's recorded result, or what the look passed */
export function lookBefore(known: PieceFacts | undefined): 'ok' | 'gap' | undefined {
  const look = known && lookOf(known);
  if (!look) return undefined;
  if (look.was === 'ok' || look.was === 'gap') return look.was;
  return look.result === 'ok' || look.result === 'gap' ? look.result : undefined;
}
