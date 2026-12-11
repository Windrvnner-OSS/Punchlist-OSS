import type { Store } from './store';

// #1120: Recovered deals can keep both IDs, so the conversation is part of the live check's identity.
export function suggestionCheckKey(
  conversation: string, answerId: string, questionId: string, version?: string,
): string {
  return JSON.stringify([conversation, answerId, questionId, version]);
}

export function setSuggestionCheck(
  store: Store, conversation: string, answerId: string, questionId: string, value: 'asking' | 'failed' | null,
  version?: string,
) {
  const key = suggestionCheckKey(conversation, answerId, questionId, version);
  store.activity(({ suggestionChecks }) => {
    const { [key]: _previous, ...rest } = suggestionChecks;
    return { suggestionChecks: value ? { ...rest, [key]: value } : rest };
  });
}
