// @vitest-environment node
// The Claude connector streams every reply. Anthropic advises streaming for a large max_tokens, and the SDK refuses a
// non-streaming call whose max_tokens could take longer than ten minutes (above about 21,333). A streamed call sends
// any limits.outputTokens.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/control', async (orig) => {
  const m = await orig<typeof import('../../src/control')>();
  return { ...m, control: { ...m.control, limits: { ...m.control.limits, outputTokens: 64_000 } } };
});
const { fakeApi } = await import('./claudeStandIn');
const { claudeTestService } = await import('./claudeTestService');

describe('a long output limit on the Claude connector', () => {
  it('sends 64,000 as max_tokens on a streamed call', async () => {
    const api = fakeApi([{ text: 'ok' }]);
    const service = claudeTestService(api);
    await expect(service.complete({ model: 'fast', prompt: 'q' })).resolves.toBe('ok');
    expect(api.sent).toMatchObject([{ stream: true, max_tokens: 64_000 }]);
  });
});
