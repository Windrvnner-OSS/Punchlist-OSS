import type { SuggestedEntry } from '../domain/suggested';
import { groupSuggestionPairs, sameSuggestionPair, suggestionPair } from '../domain/suggestionPair';
import type { LineHeader } from './conversationLog';

export type SuggestionLine = LineHeader & { s: SuggestedEntry; copy?: true };
type SuggestionLines = Map<string, Map<string, SuggestionLine[]>>;
type IsLater = (left: LineHeader, right: LineHeader) => boolean;

/** Conversation suggestion decisions (#1120) are independent of the winning answer line. */
function takeSuggestion(people: SuggestionLines, line: SuggestionLine): true {
  let conversations = people.get(line.by);
  if (!conversations) people.set(line.by, conversations = new Map());
  let lines = conversations.get(line.key);
  if (!lines) conversations.set(line.key, lines = []);
  lines.push(line);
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

function foldSuggested(lines: SuggestionLine[], later: IsLater): SuggestedEntry[] {
  return groupSuggestionPairs(lines, (line) => line.s).map((pair) => foldPair(pair, later));
}

export function suggestionLog(later: IsLater) {
  const people: SuggestionLines = new Map();
  return {
    take: (line: SuggestionLine) => takeSuggestion(people, line),
    clear: () => people.clear(),
    pair: (person: string, key: string, entry: SuggestedEntry) => {
      const lines = people.get(person)?.get(key)?.filter((line) => sameSuggestionPair(entry, line.s));
      if (lines?.length) return foldPair(lines, later);
    },
    read: (person: string) => Object.fromEntries(
      Array.from(people.get(person) ?? [], ([key, lines]) => [key, foldSuggested(lines, later)]),
    ),
  };
}
