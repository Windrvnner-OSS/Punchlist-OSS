// @vitest-environment node
// A reply body that is let go of: a failure to cancel it is noted, except the repeat of a failure already read.
import { afterEach, describe, expect, it } from 'vitest';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';
import { dropBody } from '../../src/backend/requestRetry';

afterEach(() => installErrorNotes(undefined));

const failingToCancel = () => new Response(new ReadableStream({
  cancel() { throw new TypeError('first and only failure'); },
}));

describe('dropBody', () => {
  it('notes a failure to cancel a body that was never read', async () => {
    const notes: ErrorNote[] = [];
    installErrorNotes((note) => notes.push(note));
    dropBody(failingToCancel());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notes.map((note) => note.text)).toEqual(['first and only failure']);
  });
});
