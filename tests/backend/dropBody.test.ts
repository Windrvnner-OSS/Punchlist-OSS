import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { dropBody } from '../../src/backend/requestRetry';

const failingStream = (error: Error) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(error);
    },
  });

describe('dropBody', () => {
  const notes: string[] = [];
  installErrorNotes(({ what, text }) => notes.push(`${what}: ${text}`));
  afterAll(() => installErrorNotes(undefined));
  afterEach(() => {
    notes.length = 0;
  });

  it('records the failure of a body that was never read', async () => {
    const cause = new Error('socket reset');
    const reply = new Response(failingStream(new TypeError('terminated', { cause })), { status: 401 });
    dropBody(reply);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(notes.join('\n')).toContain('terminated');
  });

  it('does not record again a failure the read already reported', async () => {
    const reply = new Response(failingStream(new TypeError('terminated')), { status: 401 });
    await expect(reply.text()).rejects.toThrow('terminated');
    dropBody(reply);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(notes).toEqual([]);
  });
});
