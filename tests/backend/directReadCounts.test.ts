// @vitest-environment node
import { slidePart, relsPart } from './fixtures/officeParts';
import { expect, it } from 'vitest';
import { readDirect, type DirectRead } from '../../src/backend/directRead';
import { wordIndex } from '../../src/backend/wordIndex';
import { nodeFolder } from '../../src/backend/nodeFolder';
import { put, tmp } from './docsKit';
import { deckWithComments, deckWithNotes, wordWithComments, zipOf } from './fixtures/zipOf';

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

it('counts 300 slide comments and indexes the final slide comment', () => {
  const deck = directReadFixture('Deck.pptx', deckWithComments(300), 'deckmarker300');
  expect(deck.read).toMatchObject({ comments: 300 });
  expect(deck.score).toBeGreaterThan(0);
});

it.each([
  ['comments', '../comments/comment1.xml', 'Deck.pptx'],
  ['notesSlide', '../notesSlides/notesSlide1.xml', 'Deck.ppsx'],
])('names a deck with a missing %s part as unread so indexing can retry it', (kind, target, name) => {
  const bytes = zipOf({
    'ppt/slides/slide1.xml': slidePart('<a:p><a:t>Body</a:t></a:p>'),
    'ppt/slides/_rels/slide1.xml.rels': relsPart(
      `<Relationship Id="annotation" Type="urn:office/${kind}" Target="${target}"/>`,
    ),
  });
  const deck = directReadFixture(name, bytes, 'body');
  expect(deck.read.textUnread).toBe(true);
  expect(deck.read.words).toBeUndefined();
  expect(deck.score).toBe(0);
});
