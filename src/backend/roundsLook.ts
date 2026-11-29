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
