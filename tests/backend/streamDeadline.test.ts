// @vitest-environment node
// The whole-request deadline ends a reply that is still streaming (full-loop proof: a stream of reasoning items ran
// 15 minutes past the 10-minute deadline). The stand-in body ignores the request's signal, like the live read did.
import { describe, expect, it } from 'vitest';
import { openAiService } from '../../src/backend/openai';
import { readTextUntilAborted } from '../../src/backend/requestRetry';

const MODELS = { fast: 'small-model', standard: 'mid-model', thorough: 'large-model' };
const EVENT =
  'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"reasoning"}}\n\n';

/** a 200 stream that never finishes, never reads the request's signal, and notes when it is cancelled */
function endlessStream(): { fetch: typeof fetch; cancelled: () => boolean } {
  let cancelled = false;
  const fetchStream: typeof fetch = async () => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const body = new ReadableStream({
      start: (controller) => {
        timer = setInterval(() => controller.enqueue(new TextEncoder().encode(EVENT)), 5);
      },
      cancel: () => {
        cancelled = true;
        clearInterval(timer);
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  return { fetch: fetchStream, cancelled: () => cancelled };
}

describe('the call deadline on a streaming reply', () => {
  it('ends the ChatGPT account route read at its deadline and lets go of the stream', async () => {
    const stream = endlessStream();
    const service = openAiService({
      base: 'https://models.example/v1/', key: 'k1', models: MODELS, fetch: stream.fetch, route: 'chatgpt',
      timeoutMs: 150, maxRetries: 0, retryMs: 1,
    });
    const started = Date.now();
    await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'unreachable' });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(stream.cancelled()).toBe(true);
  }, 5_000);

  it('ends a read of a reply on any other OpenAI-compatible route at its deadline too', async () => {
    const stream = endlessStream();
    const service = openAiService({
      base: 'https://models.example/v1/', key: 'k1', models: MODELS, fetch: stream.fetch,
      timeoutMs: 150, maxRetries: 0, retryMs: 1,
    });
    const started = Date.now();
    await expect(service.complete({ model: 'fast', prompt: 'q' })).rejects.toMatchObject({ code: 'unreachable' });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(stream.cancelled()).toBe(true);
  }, 5_000);

  it('reads a whole reply whose multi-byte character is split across chunks', async () => {
    const bytes = new TextEncoder().encode('caf\u00e9 \u2713');
    const body = new ReadableStream({
      start: (controller) => {
        controller.enqueue(bytes.slice(0, 4));
        controller.enqueue(bytes.slice(4));
        controller.close();
      },
    });
    const text = await readTextUntilAborted(new Response(body), new AbortController().signal);
    expect(text).toBe('caf\u00e9 \u2713');
  });

  it('throws the signal\'s own reason when the deadline passes mid-read', async () => {
    const stream = endlessStream();
    const reply = await stream.fetch('https://models.example/');
    await expect(readTextUntilAborted(reply, AbortSignal.timeout(100))).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(stream.cancelled()).toBe(true);
  });
});
