import type { SuggestedEntry } from '../domain/suggested';
import { groupSuggestionPairs, suggestionPair } from '../domain/suggestionPair';
import type { LineHeader } from './conversationLog';

export type SuggestionLine = LineHeader & { s: SuggestedEntry };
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
    if (matches(line.s) && (!winner || later(line, winner))) winner = line;
  }
  return winner?.s;
}

function foldSuggested(lines: SuggestionLine[], later: IsLater): SuggestedEntry[] {
  return groupSuggestionPairs(lines, (line) => line.s)
    .map((pair) => suggestionPair(pair[0].s, (matches) => newest(pair, matches, later)));
}

export function suggestionLog(later: IsLater) {
  const people: SuggestionLines = new Map();
  return {
    take: (line: SuggestionLine) => takeSuggestion(people, line),
    clear: () => people.clear(),
    read: (person: string) => Object.fromEntries(
      Array.from(people.get(person) ?? [], ([key, lines]) => [key, foldSuggested(lines, later)]),
    ),
  };
}
