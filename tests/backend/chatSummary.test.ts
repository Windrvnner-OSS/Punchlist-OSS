// @vitest-environment node
// The app's own summary of a long chat, for the routes whose service has no compaction of its own: the older
// messages are summarized by the fast model, the recent share is kept as written.
import { describe, it, expect } from 'vitest';
import { keptUserMessages, summarizeOlder, SUMMARY_LABEL, withCheckpoint } from '../../src/backend/chatSummary';
import { estimateTokens } from '../../src/backend/agentBudget';
import type { AgentKit } from '../../src/backend/agentKit';
import type { Earlier } from '../../src/backend/service';

/** a chat of `pairs` questions and answers, at deal scale when large */
const chat = (pairs: number): Earlier => Array.from({ length: pairs }, (_, i) => [
  { role: 'me' as const, text: `Question ${i + 1}?` },
  { role: 'ai' as const, text: `Answer ${i + 1}.` },
]).flat();

describe('keptUserMessages', () => {
  it('keeps the person’s most recent messages that fit the budget, as written and in order, and none of the replies', () => {
    const earlier = chat(1_000);
    const kept = keptUserMessages(earlier, 100);
    expect(kept.length).toBeGreaterThan(5);
    expect(kept.every((message) => message.role === 'me')).toBe(true);
    expect(kept.at(-1)).toEqual({ role: 'me', text: 'Question 1000?' });
    expect(kept.map((message) => message.text)).toEqual(
      earlier.filter((message) => kept.includes(message)).map((message) => message.text),
    );
    expect(estimateTokens(kept.map((message) => message.text).join(''))).toBeLessThanOrEqual(100);
  });

  it('stops at a message that does not fit, rather than skipping it for an older one', () => {
    const earlier: Earlier = [
      { role: 'me', text: 'old?' }, { role: 'me', text: 'x'.repeat(4_000) }, { role: 'me', text: 'new?' },
    ];
    expect(keptUserMessages(earlier, 100)).toEqual([{ role: 'me', text: 'new?' }]);
  });
});

describe('withCheckpoint', () => {
  it('puts the person’s recent messages before the checkpoint, then the summary, then the chat from the checkpoint', () => {
    const earlier = chat(10).map((message, i) => ({ ...message, id: `m${i}` }));
    const placed = withCheckpoint(earlier, { text: 'Before.', upTo: 'm16' });
    const summary = { role: 'ai', text: `${SUMMARY_LABEL}\nBefore.` };
    const at = placed.findIndex((message) => message.text.startsWith(SUMMARY_LABEL));
    expect(placed[at]).toEqual(summary);
    expect(placed.slice(0, at).every((message) => message.role === 'me' && Number(message.id!.slice(1)) < 16)).toBe(true);
    expect(placed.slice(at + 1)).toEqual(earlier.slice(16));
  });
});

describe('summarizeOlder', () => {
  const kit = (reply: (prompt: string) => unknown, limit = 1_000_000) => {
    const asked: { model: string; system?: string; prompt: string }[] = [];
    const fake = {
      models: async () => ({ fast: 'fast-model' }),
      inputLimit: () => limit,
      askJson: async (ask: { model: string; system?: string; prompt: string }) => {
        asked.push(ask);
        return reply(ask.prompt);
      },
    } as unknown as Pick<AgentKit, 'models' | 'inputLimit' | 'askJson'>;
    return { fake, asked };
  };

  it('asks the fast model, shows it the person’s words and fenced replies, and returns the summary', async () => {
    const { fake, asked } = kit(() => ({ summary: 'The person asked about lock-up.' }));
    const summary = await summarizeOlder(fake, chat(2));
    expect(summary).toBe('The person asked about lock-up.');
    expect(asked[0].model).toBe('fast-model');
    expect(asked[0].prompt).toContain('Person: Question 1?');
    expect(asked[0].prompt).toMatch(/You:\nBEGIN DOCUMENT TEXT \S+\nAnswer 1\./);
  });

  it('splits a chat too long for one summary request instead of sending it whole or dropping any of it', async () => {
    const { fake, asked } = kit((prompt) => ({ summary: `S${prompt.length}` }), 400);
    const summary = await summarizeOlder(fake, chat(200));
    expect(asked.length).toBeGreaterThan(1);
    expect(summary.split('\n').length).toBe(asked.length);
  });

  it('fails with the model’s name when it gives no summary: older messages are never silently left out', async () => {
    const { fake } = kit(() => null);
    await expect(summarizeOlder(fake, chat(2))).rejects.toThrow(/fast-model/);
  });

  it('labels the summary the way the prompt shows it', () => {
    expect(SUMMARY_LABEL).toBe('Summary of the earlier conversation:');
  });
});
