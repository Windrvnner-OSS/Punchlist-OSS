/** one question per pattern, each about a deal in turn; {a} and {b} are deal names */
const ABOUT_ONE = [
  'Which permits are still open on {a}?',
  'What has the counterparty on {a} not answered yet?',
  'Summarize the open findings on {a}',
  'What does the data room on {a} say about delay damages?',
];
const ABOUT_TWO = 'Compare the lock-up ratios on {a} and {b}';
/** for a person with no deals of their own yet */
const GENERIC = [
  'Which permits are still open across my deals?',
  'Which questions has the counterparty not answered yet?',
  'Summarize the open findings across my deals',
];

/** Examples for these deals: each pattern names the next deal, and two deals are compared when there are two */
export function homeExamples(dealNames: string[]): string[] {
  const names = dealNames.filter((name) => name.trim());
  if (!names.length) return GENERIC;
  // a function replacer, so a deal name holding "$&" or "$'" is shown as written, never read as a replacement pattern
  const examples = ABOUT_ONE.map((pattern, i) => pattern.replace('{a}', () => names[i % names.length]));
  if (names.length > 1) examples.splice(2, 0, ABOUT_TWO.replace('{a}', () => names[0]).replace('{b}', () => names[1]));
  return examples;
}
