import { expect, it } from 'vitest';
import { fieldReads } from '../adapters/fieldReads';
import { againstOf, cleanDrafts } from '../../src/backend/blacklines';
import { revisions, storedOutcome } from './comparisonFixture';

function doc(docId: string) {
  return { docId, name: `${docId}.pdf`, folder: '/room', rel: `${docId}.pdf` };
}

it('requires two distinct clean sides in the effective family for own provenance', () => {
  const docs = ['earlier', 'revised', 'different', 'own', 'other', 'unknown', 'duplicate'].map(doc);
  const decisions = [revisions('earlier', 'revised')];
  const outcome = storedOutcome(docs);
  outcome.comparisons = Object.entries({
    own: 'earlier', other: 'different', unknown: null, duplicate: 'revised',
  }).map(([candidate, original]) => ({ candidate, original, clean: 'revised', scope: 'full' }));
  const pairs = cleanDrafts(decisions, [outcome]);
  const against = againstOf(docs, pairs, [], new Set(), decisions, [outcome]);
  expect(Object.fromEntries(against)).toEqual({
    own: 'own', other: 'unknown', unknown: 'unknown', duplicate: 'unknown',
  });
});

it('projects 150 comparisons in a 2,000-document room with bounded name reads', () => {
  const docs = Array.from({ length: 2000 }, (_, index) => doc(String(index)));
  const outcome = storedOutcome(docs);
  outcome.comparisons = Array.from({ length: 150 }, (_, index) => ({
    candidate: String(index), original: String(index + 150), clean: String(index + 300), scope: 'full',
  }));
  const decisions = outcome.comparisons.map(({ original, clean }) => revisions(original!, clean!));
  const namesRead = fieldReads(docs, 'name');
  const pairs = cleanDrafts(decisions, [outcome]);
  const against = againstOf(docs, pairs, [], new Set(), decisions, [outcome]);
  expect(namesRead()).toBeLessThanOrEqual(12_774);
  expect([...against.values()]).toEqual(Array.from({ length: 150 }, () => 'own'));
});

it('keeps own provenance when the original is present only as its PDF rendition', () => {
  const docs = ['pdf', 'clean', 'marked'].map(doc);
  const outcome = storedOutcome(docs);
  outcome.families = [{ versions: [
    { id: 'word', renditions: ['word', 'pdf'], completeness: 'complete' },
    { id: 'clean', renditions: ['clean'], completeness: 'complete' },
  ] }];
  outcome.comparisons = [{ candidate: 'marked', original: 'word', clean: 'clean', scope: 'full' }];
  const pairs = cleanDrafts(outcome.families, [outcome]);
  expect(againstOf(docs, pairs, [], new Set(), outcome.families, [outcome]).get('marked')).toBe('own');
});

it('keeps own provenance when only the PDF of a backed version remains', () => {
  const docs = ['original', 'pdf'].map(doc);
  const outcome = storedOutcome(docs);
  outcome.families = [{
    versions: [
      { id: 'original', renditions: ['original'], completeness: 'complete' },
      { id: 'word', renditions: ['word', 'pdf'], completeness: 'complete',
        backing: { scope: 'full', original: 'original' } },
    ],
    latestVersionId: 'word',
  }];
  const pairs = cleanDrafts(outcome.families, [outcome]);
  expect(againstOf(docs, pairs, [], new Set(), outcome.families, [outcome]).get('pdf')).toBe('own');
});
