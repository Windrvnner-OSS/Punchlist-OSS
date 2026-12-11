// @vitest-environment node
import { expect, it } from 'vitest';
import { fieldReads } from '../adapters/fieldReads';
import { againstOf, cleanDrafts, pendingRelations, type BlacklineDoc } from '../../src/backend/blacklines';
// What a blackline was compared against (docs/blackline-provenance-design.md), from names and paths as written

function doc(docId: string, relations?: BlacklineDoc['relations']): BlacklineDoc {
  return { docId, name: `${docId}.pdf`, folder: '/room', rel: `${docId}.pdf`, relations };
}

function compare(docId: string, revised: string, original: string | null) {
  return doc(docId, { same: [], comparison: { revised, original }, reason: 'Markup' });
}

it('requires two distinct clean sides in the effective family for own provenance', () => {
  const docs = [
    doc('earlier', { same: ['revised'], reason: 'Revision' }), doc('revised'), doc('different'),
    compare('own', 'revised', 'earlier'), compare('other', 'revised', 'different'),
    compare('unknown', 'revised', null), compare('invalid', 'revised', 'missing'),
    compare('marked', 'revised', 'own'), compare('duplicate', 'revised', 'revised'),
  ];
  const pairs = cleanDrafts(docs);
  expect(Object.fromEntries(againstOf(docs, pairs))).toEqual({
    own: 'own', other: 'unknown', unknown: 'unknown', invalid: 'unknown', marked: 'unknown', duplicate: 'unknown',
  });
});

it('projects 150 pending PDFs and 150 comparisons in a 2,000-document room with bounded name reads', () => {
  const drafts = Array.from({ length: 150 }, (_, index) => [
    doc(`prior-${index}`, { same: [`next-${index}`], reason: 'Revision' }),
    doc(`next-${index}`, { same: [], reason: 'Reviewed' }),
    compare(`comparison-${index}`, `next-${index}`, `prior-${index}`),
  ]).flat();
  const pending = Array.from({ length: 150 }, (_, index) => doc(`pending-${index}`));
  const ordinary = Array.from({ length: 1400 }, (_, index) =>
    doc(`ordinary-${index}`, { same: [], reason: 'Independent' }));
  const docs = [...drafts, ...pending, ...ordinary];
  const namesRead = fieldReads(docs, 'name');
  const pairs = cleanDrafts(docs);
  const against = againstOf(docs, pairs);
  const waiting = pendingRelations(docs, true);
  expect(namesRead()).toBeLessThanOrEqual(12_774);
  expect(pairs.size).toBe(150);
  expect([...against.values()]).toEqual(Array.from({ length: 150 }, () => 'own'));
  expect(waiting.size).toBe(150);
});
