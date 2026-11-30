/**
 * Cutting a duplicate check's call when the service refuses it as too long (decisions: Cut-off output; #452). A call
 * asks about the items brought in (`mine`) and shows them with the items after them and the general list (`rest`): it
 * compares each of `mine` with every later one of `mine` and with all of `rest`. Halving `mine` alone would not shorten
 * it, since the whole rest is still shown, so the longer side is cut, and the pairs between the halves are asked about
 * in a call of their own, so that no pair the whole call compared goes uncompared.
 */

/** the places, in the whole list and the general list after it, of what one call asks about and shows beside it */
export interface Compare { mine: number[]; rest: number[] }

/**
 * The smaller calls that between them compare every pair `part` did. The rest is cut when it is the longer side (each
 * half is shown with all of `mine`); otherwise `mine` is cut, and the pairs between its halves go to a call that asks
 * about the first half and shows the second. Nothing when one item is shown with one other: that pair cannot be made
 * smaller. A call asking about one item with nothing to compare it with is left out.
 */
export function splitCompare({ mine, rest }: Compare): Compare[] {
  const parts = rest.length >= 2 && rest.length >= mine.length ? cutRest(mine, rest) : cutMine(mine, rest);
  return parts.filter((part) => part.mine.length > 1 || part.rest.length > 0);
}

function cutRest(mine: number[], rest: number[]): Compare[] {
  const half = Math.ceil(rest.length / 2);
  return [{ mine, rest: rest.slice(0, half) }, { mine, rest: rest.slice(half) }];
}

function cutMine(mine: number[], rest: number[]): Compare[] {
  if (mine.length < 2) return [];
  const half = Math.ceil(mine.length / 2);
  const [first, second] = [mine.slice(0, half), mine.slice(half)];
  return [{ mine: first, rest }, { mine: second, rest }, { mine: first, rest: second }];
}
