/**
 * Cutting a duplicate check's call when the service refuses it as too long (decisions: Cut-off output; #452). A call
 * asks about the items brought in (`mine`) and shows them with the items after them and the general list (`rest`): it
 * compares each of `mine` with every later one of `mine` and with all of `rest`. Halving `mine` alone would not shorten
 * it, since the whole rest is still shown, so a call is cut into calls that between them compare each of its pairs
 * once: the pairs inside `mine`, and the pairs between `mine` and `rest`, which a call asks for alone (`cross`).
 */

/** the places, in the whole list and the general list after it, of what one call asks about and shows beside it */
export interface Compare {
  mine: number[];
  rest: number[];
  /** only the pairs between `mine` and `rest` are asked for: the pairs inside `mine` are compared in another call */
  cross?: boolean;
}

/**
 * The smaller calls that between them compare every pair `part` did, each once. A call that crosses is cut on its
 * longer side. Any other call is cut into the pairs inside `mine` and the pairs between `mine` and `rest`; with no
 * `rest`, `mine` is cut in halves and the pairs between its halves are a crossing call. Nothing when one item crosses
 * one other: that pair cannot be made smaller. A call asking about one item with nothing to compare it to is left out.
 */
export function splitCompare(part: Compare): Compare[] {
  const parts = part.cross ? cutCrossing(part) : cutAll(part);
  return parts.filter((each) => each.mine.length > 1 || each.rest.length > 0);
}

function cutCrossing({ mine, rest }: Compare): Compare[] {
  if (mine.length >= rest.length && mine.length > 1) {
    const half = Math.ceil(mine.length / 2);
    return [{ mine: mine.slice(0, half), rest, cross: true }, { mine: mine.slice(half), rest, cross: true }];
  }
  if (rest.length < 2) return [];
  const half = Math.ceil(rest.length / 2);
  return [{ mine, rest: rest.slice(0, half), cross: true }, { mine, rest: rest.slice(half), cross: true }];
}

function cutAll({ mine, rest }: Compare): Compare[] {
  if (rest.length) return [{ mine, rest: [] }, { mine, rest, cross: true }];
  if (mine.length < 2) return [];
  const half = Math.ceil(mine.length / 2);
  const [first, second] = [mine.slice(0, half), mine.slice(half)];
  return [{ mine: first, rest: [] }, { mine: second, rest: [] }, { mine: first, rest: second, cross: true }];
}

/**
 * The two calls for a reply cut off at the length limit: half the items asked about each. The first half is shown the
 * second, so a pair between them is still asked about; a call that only crosses is not, since the pairs inside `mine`
 * are another call's.
 */
export function halveForCutOff({ mine, rest, cross }: Compare): Compare[] {
  const half = Math.ceil(mine.length / 2);
  const [first, second] = [mine.slice(0, half), mine.slice(half)];
  if (cross) return [{ mine: first, rest, cross }, { mine: second, rest, cross }];
  return [{ mine: first, rest: [...second, ...rest] }, { mine: second, rest }];
}

/** what a call asks of the model: `texts` are the items asked about, then those shown beside them */
export function samePrompt(count: number, texts: string[], cross: boolean): string {
  const only = cross ? ` Only a pair of one item from 1 to ${count} and one from outside that range counts.` : '';
  return 'These are items of a due diligence checklist for project-finance deals. '
    + `Items 1 to ${count} are being brought in; the others are already listed.\n`
    + `${texts.map((text, k) => `${k + 1}: ${text}`).join('\n')}\n\n`
    + `Which of items 1 to ${count} ask for exactly the same thing as another item, so that checking one settles the `
    + 'other? Be strict: only pairs you are sure of, each named once. Two items on the same subject that ask for '
    + 'different things are not a pair (an executed agreement and its terms are different things). '
    + `"why": a few words on what both ask for.${only}\n`
    + 'Reply as JSON: {"pairs": [{"a": 2, "b": 9, "why": "…"}]}';
}
