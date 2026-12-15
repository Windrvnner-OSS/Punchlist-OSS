// @vitest-environment node
// The app's own summary of a long chat, for the routes whose service has no compaction of its own: the older
// messages are summarized by the fast model, the recent share is kept as written.
import { describe, it, expect } from 'vitest';
import { splitEarlier, summarizeOlder, SUMMARY_LABEL } from '../../src/backend/chatSummary';
import type { AgentKit } from '../../src/backend/agentKit';
import type { Earlier } from '../../src/backend/service';

/** a chat of `pairs` questions and answers, at deal scale when large */
const chat = (pairs: number): Earlier => Array.from({ length: pairs }, (_, i) => [
  { role: 'me' as const, text: `Question ${i + 1}?` },
  { role: 'ai' as const, text: `Answer ${i + 1}.` },
]).flat();

describe('splitEarlier', () => {
  it('keeps the last share as written, cut before one of the person’s messages, and loses nothing', () => {
    const earlier = chat(1_000);
    const { older, recent } = splitEarlier(earlier, 40);
    expect([...older, ...recent]).toEqual(earlier);
    expect(recent.length).toBe(800);
    expect(recent[0].role).toBe('me');
  });

  it('keeps at least the last two messages', () => {
    const { recent } = splitEarlier(chat(3), 10);
    expect(recent.length).toBeGreaterThanOrEqual(2);
    expect(recent[0].role).toBe('me');
  });

  it('cuts at the person’s first later message even when it lies inside the share to keep', () => {
    const earlier = [...chat(1), { role: 'me' as const, text: 'And then?' }];
    const { older, recent } = splitEarlier(earlier, 40);
    expect(older).toEqual(chat(1));
    expect(recent).toEqual([{ role: 'me', text: 'And then?' }]);
  });

  it('cuts before the new question when the chat is one exchange, as Open WebUI does', () => {
    expect(splitEarlier(chat(1), 40)).toEqual({ older: chat(1), recent: [] });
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
