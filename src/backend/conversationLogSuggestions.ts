import type { SuggestedEntry } from '../domain/suggested';
import { suggestionPairKey, suggestionPair } from '../domain/suggestionPair';
import type { LineHeader } from './conversationSave';

export type SuggestionLine = LineHeader & { s: SuggestedEntry; copy?: true };
type SuggestionLines = Map<string, Map<string, SuggestionLine[]>>;
type IsLater = (left: LineHeader, right: LineHeader) => boolean;

/** Conversation suggestion decisions (#1120) are independent of the winning answer line. */
function takeSuggestion(conversations: SuggestionLines, line: SuggestionLine): true {
  let pairs = conversations.get(line.key);
  if (!pairs) {
    pairs = new Map();
    conversations.set(line.key, pairs);
  }
  const key = suggestionPairKey(line.s);
  const lines = pairs.get(key);
  if (lines) lines.push(line);
  else pairs.set(key, [line]);
  return true;
}

function newest(
  lines: SuggestionLine[], matches: (entry: SuggestedEntry) => boolean, later: IsLater,
) {
  let winner: SuggestionLine | undefined;
  for (const line of lines) {
    if (matches(line.s) && (!winner || preferred(line, winner, later))) winner = line;
  }
  return winner?.s;
}

/** #1120: A recovery copy fills gaps even when the destination's own facts sync after it. */
function preferred(line: SuggestionLine, winner: SuggestionLine, later: IsLater) {
  return line.copy === winner.copy ? later(line, winner) : !line.copy;
}

function foldPair(lines: SuggestionLine[], later: IsLater) {
  const originalVerdict = newest(lines.filter((line) => !line.copy), (entry) => !!entry.verdict, later);
  const compatible = originalVerdict ? lines.filter((line) =>
    !line.copy || !line.s.proposed || line.s.text === originalVerdict.text) : lines;
  return suggestionPair(lines[0].s, (matches) => newest(compatible, matches, later));
}

export function suggestionLog(later: IsLater) {
  const conversations: SuggestionLines = new Map();
  return {
    take: (line: SuggestionLine) => takeSuggestion(conversations, line),
    clear: () => conversations.clear(),
    pair: (key: string, entry: SuggestedEntry) => {
      const lines = conversations.get(key)?.get(suggestionPairKey(entry));
      if (lines?.length) return foldPair(lines, later);
    },
    read: () => Object.fromEntries(
      Array.from(conversations, ([key, pairs]) => [
        key, [...pairs.keys()].sort().map((pair) => foldPair(pairs.get(pair)!, later)),
      ]),
    ),
  };
}
