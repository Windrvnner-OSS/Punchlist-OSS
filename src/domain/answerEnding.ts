export const ANSWER_ENDINGS = ['answered', 'stopped', 'ranOut', 'failedTwice'] as const;
export type AnswerEnding = typeof ANSWER_ENDINGS[number];

export function endingNotice(ending: AnswerEnding | undefined, text: string): string | undefined {
  if (ending === 'ranOut') return 'Stopped before an answer: ran out of turns';
  if (text) return undefined;
  if (ending === 'stopped') return 'Stopped before an answer';
  if (ending === 'failedTwice') return 'Stopped before an answer: the same tool call failed twice';
}
