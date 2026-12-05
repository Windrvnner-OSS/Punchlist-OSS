/**
 * The questions a person is choosing from, narrowed as they type (picked from a list, never a number
 * typed from memory). "12", "Q12" or "q 12" puts Q12 first, then the questions whose number starts with it, then
 * those whose text has a word starting with it. Ordinary text matches a phrase
 * starting at a word in the question text. Otherwise in order of number; nothing typed keeps them all.
 */
import { wordStartMatcher } from './words';

/** The queue searches the title and, for questions, either spelling of the displayed number (#1889). */
export function queueTextMatcher(typed = '') {
  const matches = wordStartMatcher(typed);
  return (title: string, number = '') =>
    matches(title) || (!!number && (matches(number) || matches(number.slice(1))));
}

export function findQuestions<Q extends { n: number; text: string }>(typed: string, questions: Q[]): Q[] {
  const all = [...questions].sort((a, b) => a.n - b.n);
  const text = typed.trim();
  if (!text) return all;
  const num = /^q?\s*(\d+)$/i.exec(text)?.[1];
  if (num) {
    const inText = wordStartMatcher(num);
    const rank = (q: Q) => (String(q.n) === num ? 0 : String(q.n).startsWith(num) ? 1 : inText(q.text) ? 2 : 3);
    return all.filter((q) => rank(q) < 3).sort((a, b) => rank(a) - rank(b) || a.n - b.n);
  }
  const matches = wordStartMatcher(text);
  return all.filter((q) => matches(q.text));
}
