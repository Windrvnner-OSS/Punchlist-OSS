// @vitest-environment node
// The whole-request deadline ends a reply that is still streaming (full-loop proof: a stream of reasoning items ran
// 5 minutes past the 10-minute deadline, until the service closed it at 15). The stand-in body ignores the
// request's signal, like the live read did.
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

  const doneEvent = { type: 'response.completed', response: { id: 'r', status: 'completed', output: [{
    type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'the answer' }] }] } };
  const head = 'event: response.completed';
  const body = JSON.stringify(doneEvent);
  const spaced = JSON.stringify(doneEvent, null, 1).replace(/\n\s*/g, ' ');
  const framings: [string, string][] = [
    ['compact JSON and LF', `${head}\ndata: ${body}\n\n`],
    ['spaced JSON', `${head}\ndata: ${spaced}\n\n`],
    ['a keepalive comment after it in the same chunk', `${head}\ndata: ${body}\n\n: keepalive\n`],
    ['CRLF framing', `${head}\r\ndata: ${body}\r\n\r\n`],
  ];
  it.each(framings)('answers from a completed event the stream never closes after (%s)', async (_, wire) => {
    let cancelled = false;
    const open: typeof fetch = async () => new Response(new ReadableStream({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode(wire));
      },
      cancel: () => {
        cancelled = true;
      },
    }), { status: 200 });
    const service = openAiService({
      base: 'https://models.example/v1/', key: 'k1', models: MODELS, fetch: open, route: 'chatgpt',
      timeoutMs: 5_000, maxRetries: 0, retryMs: 1,
    });
    await expect(service.complete({ model: 'fast', prompt: 'q' })).resolves.toBe('the answer');
    expect(cancelled).toBe(true);
  }, 5_000);

  it('answers without waiting for a cancel that never settles', async () => {
    const open: typeof fetch = async () => new Response(new ReadableStream({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode(framings[0][1]));
      },
      cancel: () => new Promise<void>(() => undefined),
    }), { status: 200 });
    const service = openAiService({
      base: 'https://models.example/v1/', key: 'k1', models: MODELS, fetch: open, route: 'chatgpt',
      timeoutMs: 5_000, maxRetries: 0, retryMs: 1,
    });
    await expect(service.complete({ model: 'fast', prompt: 'q' })).resolves.toBe('the answer');
  }, 5_000);

  it('throws the signal\'s reason when the stream fails as the signal aborts', async () => {
    const abort = new AbortController();
    const reason = new DOMException('Timed out', 'TimeoutError');
    const body = new ReadableStream({
      start: (controller) => {
        abort.signal.addEventListener('abort', () => controller.error(new TypeError('terminated')));
      },
    });
    const read = readTextUntilAborted(new Response(body), abort.signal);
    abort.abort(reason);
    await expect(read).rejects.toBe(reason);
  });

  it('throws at once when the signal has already aborted', async () => {
    const reason = new DOMException('Timed out', 'TimeoutError');
    await expect(readTextUntilAborted(new Response(null), AbortSignal.abort(reason))).rejects.toBe(reason);
  });
});
