// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { homeExamples } from '../../src/app/homeExamples';

describe('home example questions', () => {
  it('inserts the comparison in rotation order and keeps literal dollar substitutions', () => {
    expect(homeExamples(['Alpha $& Co', "Beta $' Ltd"])).toEqual([
      'Which permits are still open on Alpha $& Co?',
      "What has the counterparty on Beta $' Ltd not answered yet?",
      "Compare the lock-up ratios on Alpha $& Co and Beta $' Ltd",
      'Summarize the open findings on Alpha $& Co',
      "What does the data room on Beta $' Ltd say about delay damages?",
    ]);
  });

  it('names just the one deal for each example when the other names are blank', () => {
    expect(homeExamples(['  ', 'Project Proseware', '\t'])).toEqual([
      'Which permits are still open on Project Proseware?',
      'What has the counterparty on Project Proseware not answered yet?',
      'Summarize the open findings on Project Proseware',
      'What does the data room on Project Proseware say about delay damages?',
    ]);
  });

  it('uses the generic rotation when there are no nonblank names', () => {
    const examples = [
      'Which permits are still open across my deals?',
      'Which questions has the counterparty not answered yet?',
      'Summarize the open findings across my deals',
    ];
    expect(homeExamples([])).toEqual(examples);
    expect(homeExamples(['  ', '\t'])).toEqual(examples);
  });
});
