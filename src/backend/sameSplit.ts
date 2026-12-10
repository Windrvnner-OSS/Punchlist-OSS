/**
 * Cutting a duplicate check's call when the service refuses it as too long (decisions: Cut-off output; #452). A call
 * asks about the items brought in (`mine`) and shows them with the items after them and the general list (`rest`): it
 * compares each of `mine` with every later one of `mine` and with all of `rest`. Halving `mine` alone would not shorten
 * it, since the whole rest is still shown, so a call is cut into calls that between them compare each of its pairs
 * once: the pairs inside `mine`, and the pairs between `mine` and `rest`, which a call asks for alone (`cross`).
 */
import { failureDetails } from '../domain/failureDetails';
import type { quotaFailure } from './aiFailure';
import { asData } from './documentData';

type Failure = ReturnType<typeof quotaFailure>;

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
    + `${asData(texts.map((text, k) => `${k + 1}: ${text}`).join('\n'))}\n\n`
    + `Which of items 1 to ${count} ask for exactly the same thing as another item, so that checking one settles the `
    + 'other? Be strict: only pairs you are sure of, each named once. Two items on the same subject that ask for '
    + 'different things are not a pair (an executed agreement and its terms are different things). '
    + `"why": a few words on what both ask for.${only}\n`
    + 'Reply as JSON: {"pairs": [{"a": 2, "b": 9, "why": "…"}]}';
}

/** why items were not compared: the service could not be reached, or a call failed */
type Why = 'unreachable' | 'failed';

/** the items whose comparison was not answered whole, each once, and why (a call cut in two may fail twice) */
export class LostItems {
  private readonly whyBy = new Map<number, Why>();

  /** what the service first said when it failed (Decision: a failure keeps its reason) */
  private firstCause: string | undefined;
  private firstDetails: ReturnType<typeof failureDetails> = {};

  /** the first spend cap the service named, kept so the failure shows it (#450) */
  private firstQuota: Failure | undefined;

  lose(places: number[], why: Why, cause?: string, quota?: Failure, error?: unknown): void {
    if (this.firstCause === undefined && cause !== undefined) {
      this.firstCause = cause;
      this.firstDetails = failureDetails(error);
    }
    this.firstQuota ??= quota;
    for (const place of places) {
      if (!this.whyBy.has(place)) this.whyBy.set(place, why);
    }
  }

  get cause(): string | undefined {
    return this.firstCause;
  }

  get details() {
    return this.firstDetails;
  }

  get quota(): Failure | undefined {
    return this.firstQuota;
  }

  get size(): number {
    return this.whyBy.size;
  }

  /** the likelier of the two reasons: the service could not be reached unless more items failed for another one */
  kind(): Why {
    const unreached = [...this.whyBy.values()].filter((why) => why === 'unreachable').length;
    return unreached >= this.size - unreached ? 'unreachable' : 'failed';
  }

  places(): number[] {
    return [...this.whyBy.keys()].sort((a, b) => a - b);
  }
}

/**
 * The lightest request the service refused as too long, in tokens of the items it showed: a call showing as many is
 * cut without being sent, since it would be refused too.
 */
export class Refusals {
  private lightest = Infinity;

  constructor(private readonly weigh: (places: number[]) => number) {}

  learn(shown: number[]): void {
    this.lightest = Math.min(this.lightest, this.weigh(shown));
  }

  tooHeavy(shown: number[]): boolean {
    return this.lightest < Infinity && this.weigh(shown) >= this.lightest;
  }
}

/** a call cut into smaller ones, each asked by `ask`; a pair too long even alone leaves its item missed */
export async function askCut(part: Compare, ask: (each: Compare) => Promise<void>, lost: LostItems): Promise<void> {
  const smaller = splitCompare(part);
  if (!smaller.length) {
    lost.lose(part.mine, 'failed');
    return;
  }
  await askAll(smaller, ask);
}

/** the calls one after the other */
export async function askAll(parts: Compare[], ask: (each: Compare) => Promise<void>): Promise<void> {
  for (const each of parts) await ask(each);
}
