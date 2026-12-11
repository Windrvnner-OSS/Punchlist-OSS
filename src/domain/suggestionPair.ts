import type { SuggestedEntry } from './suggested';

export function suggestionPairKey({ answer, question, answerVersion }: SuggestedEntry) {
  return JSON.stringify([answer, question, answerVersion]);
}

export const sameSuggestionPair = (left: SuggestedEntry, right: SuggestedEntry) =>
  left.answer === right.answer && left.question === right.question && left.answerVersion === right.answerVersion;

/** #1120: Recovery fills missing facts without replacing a proposal or verdict kept on the copy. */
export function missingCopiedFact(saved: SuggestedEntry | undefined, entry: SuggestedEntry) {
  if (!saved) return true;
  if (entry.putAway) return !saved.putAway;
  if (entry.proposed) return !saved.proposed && (!saved.verdict || saved.text === entry.text);
  return !saved.verdict && (!saved.proposed || saved.text === entry.text);
}

export function groupSuggestionPairs<Fact>(facts: Fact[], entryOf: (fact: Fact) => SuggestedEntry): Fact[][] {
  const pairs = new Map<string, Fact[]>();
  for (const fact of facts) {
    const key = suggestionPairKey(entryOf(fact));
    const pair = pairs.get(key);
    if (pair) pair.push(fact);
    else pairs.set(key, [fact]);
  }
  return [...pairs.keys()].sort().map((key) => pairs.get(key)!);
}

type NewestFact = (matches: (entry: SuggestedEntry) => boolean) => SuggestedEntry | undefined;

/** Project one pair once its store can select the newest fact of each kind. */
export function suggestionPair(
  { answer, question, answerVersion }: SuggestedEntry, newest: NewestFact,
): SuggestedEntry {
  const proposal = newest((entry) => entry.proposed === true);
  const verdict = newest((entry) => !!entry.verdict && (!proposal || entry.text === proposal.text));
  const dismissal = newest((entry) => entry.putAway === true);
  const text = proposal?.text ?? verdict?.text ?? dismissal?.text;
  return {
    answer, question, ...(answerVersion ? { answerVersion } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(proposal ? { proposed: true } : {}),
    ...(proposal?.order !== undefined ? { order: proposal.order } : {}),
    ...(dismissal ? { putAway: true } : {}),
    ...(verdict?.verdict ? { verdict: verdict.verdict } : {}),
  };
}
