import type { SuggestedEntry } from './suggested';

export function groupSuggestionPairs<Fact>(facts: Fact[], entryOf: (fact: Fact) => SuggestedEntry): Fact[][] {
  const pairs = new Map<string, Fact[]>();
  for (const fact of facts) {
    const { answer, question } = entryOf(fact);
    const key = JSON.stringify([answer, question]);
    const pair = pairs.get(key);
    if (pair) pair.push(fact);
    else pairs.set(key, [fact]);
  }
  return [...pairs.keys()].sort().map((key) => pairs.get(key)!);
}

type NewestFact = (matches: (entry: SuggestedEntry) => boolean) => SuggestedEntry | undefined;

/** Project one pair once its store can select the newest fact of each kind. */
export function suggestionPair({ answer, question }: SuggestedEntry, newest: NewestFact): SuggestedEntry {
  const proposal = newest((entry) => entry.proposed === true);
  const verdict = newest((entry) => !!entry.verdict && (!proposal || entry.text === proposal.text));
  const dismissal = newest((entry) => entry.putAway === true);
  const text = proposal?.text ?? verdict?.text ?? dismissal?.text;
  return {
    answer, question,
    ...(text !== undefined ? { text } : {}),
    ...(proposal ? { proposed: true } : {}),
    ...(proposal?.order !== undefined ? { order: proposal.order } : {}),
    ...(dismissal ? { putAway: true } : {}),
    ...(verdict?.verdict ? { verdict: verdict.verdict } : {}),
  };
}
