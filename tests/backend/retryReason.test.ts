import { describe, expect, it } from 'vitest';
import { OVER_TARGET_REASON } from '../../src/backend/overlongText';
import { idsNotGiven } from '../../src/backend/recordIds';
import { reasonedTries, unusableTextLists } from '../../src/backend/retryReason';

const reason = idsNotGiven(['q_X']) as string;

describe('the reason a call that is asked again gives (#1665)', () => {
  it('sends the first try as it is, and the next with the reason the last reply gave', () => {
    const tries = reasonedTries();
    expect(tries.prompted({ prompt: 'Ask.' })).toEqual({ prompt: 'Ask.' });
    expect(tries.failed(reason)).toBe(true);
    expect(tries.prompted({ prompt: 'Ask.' })).toEqual({ prompt: `Ask.${reason}` });
  });

  it('leaves no reason after an empty reply, or a reply that gave none', () => {
    const tries = reasonedTries();
    tries.failed(reason);
    expect(tries.failed(true)).toBe(true);
    expect(tries.prompted({ prompt: 'Ask.' }).prompt).toBe('Ask.');
    tries.failed(reason);
    expect(tries.failed(false)).toBe(false);
    expect(tries.prompted({ prompt: 'Ask.' }).prompt).toBe('Ask.');
  });

  it('names both what a reply named without being given and a text over the target', () => {
    const tries = reasonedTries();
    const over = JSON.stringify({ text: 'x'.repeat(40_000) });
    tries.failed(reason, over);
    expect(tries.prompted({ prompt: 'Ask.' }).prompt).toBe(`Ask.${reason}${OVER_TARGET_REASON}`);
  });

  it('keeps one call’s reason from another call', () => {
    const one = reasonedTries();
    one.failed(reason);
    expect(reasonedTries().prompted({ prompt: 'Ask.' }).prompt).toBe('Ask.');
  });
});


it.each([
  { tool: ' FOLDER ', folder: ['Room', 7] },
  { tool: 'folder', folder: ['Room', 7], args: {} },
  { tool: ' OPEN_FOLDER ', path: ['Room', 7] },
])('validates the same folder text that the agent reads from %j', (reply) => {
  expect(unusableTextLists(reply)).toBe(true);
});

it('still refuses a non-text risk title in a non-memo reply', () => {
  const reply = { items: [{ risks: [{ title: ['Pending approval', 42] }] }] };
  expect(unusableTextLists(reply)).toBe(true);
});

it.each([{ notes: [['x']] }, { query: [[1]] }, { text: [[5]] }])(
  'sends back invalid text members in %j',
  (reply) => expect(unusableTextLists(reply)).toBe(true),
);
