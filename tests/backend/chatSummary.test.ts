// @vitest-environment node
// The app's own summary of a long chat, for the routes whose service has no compaction of its own: the older
// messages are summarized by the fast model, the recent share is kept as written.
import { describe, it, expect } from 'vitest';
import { keptUserMessages, summarizeOlder, SUMMARY_LABEL, withCheckpoint } from '../../src/backend/chatSummary';
import type { AgentKit } from '../../src/backend/agentKit';
import type { Earlier } from '../../src/backend/service';

/** a chat of `pairs` questions and answers, at deal scale when large */
const chat = (pairs: number): Earlier => Array.from({ length: pairs }, (_, i) => [
  { role: 'me' as const, text: `Question ${i + 1}?` },
  { role: 'ai' as const, text: `Answer ${i + 1}.` },
]).flat();

describe('keptUserMessages', () => {
  it('keeps the person’s newest messages that fit the budget, as written, in order, and no replies', () => {
    const earlier = chat(1_000);
    const kept = keptUserMessages(earlier, 100);
    expect(kept.length).toBeGreaterThan(5);
    expect(kept.every((message) => message.role === 'me')).toBe(true);
    expect(kept.at(-1)).toEqual({ role: 'me', text: 'Question 1000?' });
    expect(kept.map((message) => message.text)).toEqual(
      earlier.filter((message) => kept.includes(message)).map((message) => message.text),
    );
    expect(Buffer.byteLength(kept.map((message) => message.text).join(''))).toBeLessThanOrEqual(100 * 4);
  });

  it('cuts the middle out of the message that does not fit and stops there, as Codex does', () => {
    const big = `${'a'.repeat(3_000)}${'b'.repeat(3_000)}`;
    const earlier: Earlier = [
      { role: 'me', text: 'old?' }, { role: 'me', text: big }, { role: 'me', text: 'new?' },
    ];
    const kept = keptUserMessages(earlier, 100);
    expect(kept).toHaveLength(2);
    expect(kept[1]).toEqual({ role: 'me', text: 'new?' });
    expect(kept[0].text).toBe(`${'a'.repeat(198)}…1401 tokens truncated…${'b'.repeat(198)}`);
  });

  it('counts UTF-8 bytes at four to a token and cuts on character boundaries, as Codex does', () => {
    const [wide] = keptUserMessages([{ role: 'me', text: '😀'.repeat(3_000) }], 100);
    expect(wide.text).toBe(`${'😀'.repeat(50)}…2900 tokens truncated…${'😀'.repeat(50)}`);
    const [euro] = keptUserMessages([{ role: 'me', text: '€'.repeat(1_000) }], 10);
    expect(euro.text).toBe(`${'€'.repeat(6)}…740 tokens truncated…${'€'.repeat(6)}`);
    const exact = 'x'.repeat(400);
    expect(keptUserMessages([{ role: 'me', text: exact }], 100)).toEqual([{ role: 'me', text: exact }]);
  });

  it('never cuts a character in two when it truncates', () => {
    const big = '😀'.repeat(3_000);
    const [kept] = keptUserMessages([{ role: 'me', text: big }], 100);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(kept.text)).toBe(false);
  });
});

describe('withCheckpoint', () => {
  it('puts the person’s recent messages, then the summary, then the chat from the checkpoint', () => {
    const earlier = chat(10).map((message, i) => ({ ...message, id: `m${i}` }));
    const placed = withCheckpoint(earlier, { text: 'Before.', upTo: 'm16' });
    const summary = { role: 'ai', text: `${SUMMARY_LABEL}\nBefore.` };
    const at = placed.findIndex((message) => message.text.startsWith(SUMMARY_LABEL));
    expect(placed[at]).toEqual(summary);
    const before = placed.slice(0, at);
    expect(before.every((message) => message.role === 'me' && Number(message.id!.slice(1)) < 16)).toBe(true);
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

  it('drops the oldest message and asks again when the request is too long, as Codex does', async () => {
    const tooLong = Object.assign(new Error('too long'), { code: 'toolong' });
    const prompts: string[] = [];
    const fake = {
      models: async () => ({ fast: 'fast-model' }),
      inputLimit: () => 1_000_000,
      askJson: async (ask: { prompt: string }) => {
        prompts.push(ask.prompt);
        if (prompts.length < 3) throw tooLong;
        return { summary: 'S' };
      },
    } as unknown as Pick<AgentKit, 'models' | 'inputLimit' | 'askJson'>;
    expect(await summarizeOlder(fake, chat(3))).toBe('S');
    expect(prompts[0]).toContain('Question 1?');
    expect(prompts[2]).not.toContain('Question 1?');
    expect(prompts[2]).not.toContain('Answer 1.');
    expect(prompts[2]).toContain('Question 2?');
  });

  it('fails with the model’s name when it gives no summary: older messages are never silently left out', async () => {
    const { fake } = kit(() => null);
    await expect(summarizeOlder(fake, chat(2))).rejects.toThrow(/fast-model/);
  });

  it('labels the summary the way the prompt shows it', () => {
    expect(SUMMARY_LABEL).toBe('Summary of the earlier conversation:');
  });
});
