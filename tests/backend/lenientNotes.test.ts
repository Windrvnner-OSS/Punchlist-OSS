// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { readJson } from '../../src/backend/lenient';
import { installErrorNotes, type ErrorNote } from '../../src/ports/errorNotes';

// Reply shapes seen in a full-loop run: each was read, yet a failure was logged for a wider slice of the reply that
// the read never needed.
const search = '{"what":"search","query":"a"}';
const answer = '{"what":"answer","text":"x"}';
const readShapes: Record<string, string> = {
  objectThenAside: `${answer} (see {note})`,
  fencedPlusProse: `\`\`\`json\n${answer}\n\`\`\`\nThe {a} and {b} parts follow.`,
  twoWithProse: `${answer} and {"b":2}`,
  trailingWord: `${answer} κ{α}`,
  trailingSentence: `${answer}\nΗ απάντηση {είναι} αυτή.`,
  adjacentObjects: `${search}${answer}`,
  objectThenWordThenObject: `${answer} then ${search}`,
};

const notes: ErrorNote[] = [];
const capture = () => installErrorNotes((note) => notes.push(note));
afterEach(() => {
  installErrorNotes(undefined);
  notes.length = 0;
});

describe('the failure log after reading a reply', () => {
  it.each(Object.entries(readShapes))('a reply that was read leaves no entry: %s', (_shape, reply) => {
    capture();
    expect(readJson(reply, ['what'])).not.toBeNull();
    expect(notes).toEqual([]);
  });

  it('a reply that cannot be read still leaves an entry', () => {
    capture();
    expect(readJson('Here it is: {(} and {"what" ((}', ['what'])).toBeNull();
    expect(notes.length).toBeGreaterThan(0);
  });
});
