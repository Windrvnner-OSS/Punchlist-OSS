import { tokens } from '../domain/words';
import { containsSide, type Read } from './familySettlement';

/**
 * #2098 A tracked passage can insert or delete a whole paragraph, so one side is empty. An empty side holds in a
 * draft when the other side's text is absent from it; a side with text holds when the draft contains it.
 */
export function sideHolds(draft: Read, side: string, otherSide: string) {
  return tokens(side).length ? containsSide(draft, side) : !containsSide(draft, otherSide);
}

/** A passage changes the text when at least one side has words and the two sides differ. */
export function changesText(before: string, after: string) {
  return (tokens(before).length > 0 || tokens(after).length > 0)
    && tokens(before).join(' ') !== tokens(after).join(' ');
}
