// @vitest-environment node
import { expect, it } from 'vitest';
import { readDirect, type DirectRead } from '../../src/backend/directRead';
import { wordIndex } from '../../src/backend/wordIndex';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { put, tmp } from './docsKit';
import { deckWithNotes, wordWithComments } from './fixtures/zipOf';

function directReadFixture(name: string, bytes: Uint8Array, search: string, pages?: number) {
  const dir = tmp();
  const file = put(dir, name, bytes);
  const index = wordIndex(nodeFolder(dir));
  const read: DirectRead = { textUnread: false, pages };
  readDirect(index, 'deal', 'doc', name, file, read);
  const score = index.score('deal', new Set([search]), [{ docId: 'doc', named: new Set<string>() }]).get('doc');
  return { read, score };
}


it('indexes the end of a 2,000-comment Word file and a 300-slide deck', () => {
  const word = directReadFixture('Review.docx', wordWithComments(2_000), 'reviewmarker2000');
  expect(word.read).toMatchObject({ comments: 2_000 });
  expect(word.score).toBeGreaterThan(0);
  const deck = directReadFixture('Deck.pptx', deckWithNotes(300, 2), 'speakermarker300');
  expect(deck.read).toMatchObject({ notes: 150 });
  expect(deck.score).toBeGreaterThan(0);
});

it('omits zero counts but backfills comments on a previously converted file', () => {
  const empty = directReadFixture('Deck.pptx', deckWithNotes(1, 2), 'notes');
  expect(empty.read).not.toHaveProperty('notes');
  expect(empty.read).not.toHaveProperty('comments');
  const converted = directReadFixture('Review.docx', wordWithComments(2), 'reviewmarker2', 9);
  expect(converted.read).toMatchObject({ pages: 9, comments: 2 });
});
