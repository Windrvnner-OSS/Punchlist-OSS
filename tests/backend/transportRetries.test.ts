// @vitest-environment node
// Editing the control file's `limits.aiRetries` changes how often the connectors ask a busy model service again
// when the caller gives no number of its own.
import { describe, expect, it, vi } from 'vitest';
import { openAiService } from '../../src/backend/openai';
import { fakeServer } from './openaiStandIn';

const setting = vi.hoisted(() => ({ aiRetries: 2 }));
vi.mock('../../src/control', async (original) => {
  const actual = await original<typeof import('../../src/control')>();
  const limits = { ...actual.control.limits, get aiRetries() { return setting.aiRetries; } };
  return { ...actual, control: { ...actual.control, limits } };
});

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const busy = (times: number) => [...Array.from({ length: times }, () => ({ status: 503 })), { text: 'fine' }];

describe('a busy server is asked again as often as limits.aiRetries says', () => {
  it.each([[0, 1], [1, 2], [4, 5]])('with %i retries, a reply after %i busy answers', async (retries, busyAnswers) => {
    setting.aiRetries = retries;
    const connect = () => openAiService({ base: 'https://models.example/v1/', key: 'k1', models: MODELS,
      fetch: fakeServer({ replies: busy(busyAnswers) }).fetch, retryMs: 1 });
    await expect(connect().complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'unreachable' });
    setting.aiRetries = retries + 1;
    expect(await connect().complete({ model: 'fast', prompt: 'q' })).toBe('fine');
  });
});
