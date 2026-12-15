// @vitest-environment node
/** What the model's token budget counts of a chat's earlier messages. */
import { describe, it, expect } from 'vitest';
import { control } from '../../src/control';
import { earlierContextBytes, messageTokens } from '../../src/backend/agentTalk';
import { answerHistory } from '../../src/backend/fencedPrompts';

const chat = Array.from({ length: 2_000 }, (_v, i) => ({
  role: i % 2 ? ('ai' as const) : ('me' as const), text: `Message ${i} about the facility and its lock-up.`,
}));

describe('messageTokens', () => {
  it('counts the earlier messages a service that compacts itself is sent as messages', () => {
    const bare = messageTokens({ prompt: 'q', files: [] });
    expect(messageTokens({ prompt: 'q', files: [], earlier: chat })).toBeGreaterThan(bare + 10_000);
  });
});

describe('earlierContextBytes', () => {
  const limit = 125_000 * control.limits.charsPerToken;
  it('is nothing for a chat with no earlier messages', () => {
    expect(earlierContextBytes({}, { earlier: [] }, limit)).toBe(0);
  });
  it('counts a short chat in full', () => {
    const short = chat.slice(0, 4);
    expect(earlierContextBytes({}, { earlier: short }, limit)).toBe(Buffer.byteLength(answerHistory(short)));
  });
  it('counts a chat that will be summarized only as the person’s recent messages kept as written, so search pages stay full', () => {
    const bytes = earlierContextBytes({}, { earlier: chat }, 40_000);
    expect(bytes).toBe(control.limits.chatKeepTokens * control.limits.charsPerToken);
  });
});
