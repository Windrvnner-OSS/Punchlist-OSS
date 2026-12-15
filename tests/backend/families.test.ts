// @vitest-environment node
import { revisions } from './comparisonFixture';
import { expect, it } from 'vitest';
import { familyBlock } from '../../src/backend/familyClues';
import { families, type Draft } from '../../src/backend/families';
import type { LinkRead } from '../../src/backend/familyLinks';

function draft(docId: string, path: string): Draft {
  return { docId, path };
}

function link(docId: string, family: string | null, current = false): LinkRead {
  return {
    inConflict: false,
    link: {
      id: docId, rev: 1, dealId: 'deal', docId, mode: family ? 'linked' : 'alone', family, current,
      createdAt: '', updatedAt: '',
    },
  };
}

const chain = [
  draft('a', 'Terms.docx'),
  draft('b', 'Finance/another name.pdf'),
  draft('c', 'Finance/Third.pdf'),
  draft('d', '@attachments/deal/pc/Last.pdf'),
];
const members = (groups: ReturnType<typeof families>) =>
  groups.map(({ drafts }) => drafts.map(({ docId }) => docId).sort()).sort();

const decisions = [revisions('a', 'b', 'c', 'd', 'absent')];

it('leaves the roster separate without decisions and ignores absent members of a stored family', () => {
  expect(families(chain)).toEqual([]);
  const grouped = families(chain, [], decisions);
  expect(members(grouped)).toEqual([['a', 'b', 'c', 'd']]);
  expect(grouped[0].name).toBe('Terms.docx / another name.pdf / Third.pdf / Last.pdf');
});

it('keeps separate linked groups with their own keys', () => {
  const docs = [...chain, draft('e', 'E.pdf'), draft('f', 'F.pdf')];
  const links = [link('b', 'first'), link('e', 'first', true), link('c', 'second'), link('f', 'second')];
  const grouped = families(docs, links);
  expect(members(grouped)).toEqual([['b', 'e'], ['c', 'f']]);
  expect(grouped.find(({ name }) => name === 'E.pdf')).toMatchObject({ key: 'first', selectedDocId: 'e' });
});

it('keeps the automatic decision when the proposed linked group has competing currents', () => {
  expect(members(families(chain, [link('b', 'broken', true), link('c', 'broken', true)], decisions)))
    .toEqual([['a', 'b', 'c', 'd']]);
});

it('keeps gone drafts but does not infer family membership from names', () => {
  const docs = [
    { ...chain[0], gone: true, path: 'Renamed.pdf' }, chain[1],
    draft('x', 'Credit Agreement v1.pdf'), draft('y', 'Credit Agreement v2.pdf'),
  ];
  expect(members(families(docs, [], decisions))).toEqual([['a', 'b']]);
});

it('assembles a 40-draft family among 2,000 documents in under a second', () => {
  const docs = Array.from({ length: 2000 }, (_, index) =>
    draft(String(index), `Mixed/File ${index}.pdf`));
  const start = performance.now();
  const grouped = families(docs, [], [revisions(...docs.slice(0, 40).map(({ docId }) => docId))]);
  expect(performance.now() - start).toBeLessThan(1000);
  expect(grouped.map(({ drafts }) => drafts.length)).toEqual([40]);
});

it('labels automatic families with their shared name after removing written dates', () => {
  const grouped = families([
    draft('a', 'Archive/Nacre 2024-12-31.pdf'),
    draft('b', 'Archive/Nacre 2025-01-31.docx'),
  ], [], decisions);
  expect(grouped[0].name).toBe('Nacre');
});

const fork = {
  ...revisions('a', 'b', 'c', 'd'),
  latestVersionId: 'd',
  lastCompleteVersionId: 'a',
  order: [['a', 'c'], ['b', 'c'], ['c', 'd']],
} as const;

it('uses the newest by saved evidence when the newest draft in a fork is gone', () => {
  const docs = chain.map((doc) => ({ ...doc, gone: doc.docId === 'd' }));
  const [family] = families(docs, [], [fork]);
  expect(family).toMatchObject({ latestVersionId: 'c', lastCompleteVersionId: 'a' });
  expect(family.drafts.filter(({ current }) => current).map(({ docId }) => docId)).toEqual(['c']);
  expect(family.drafts.find(({ docId }) => docId === 'd')).toMatchObject({ gone: true, current: false });
  expect(familyBlock(family, new Map(), (id) => id)).toContain(
    'Current version is the next newest by evidence; the newest draft is no longer in the room.',
  );
  const [restored] = families(chain, [], [fork]);
  expect(restored.latestVersionId).toBe('d');
  expect(restored.drafts.filter(({ current }) => current).map(({ docId }) => docId)).toEqual(['d']);
});

it('leaves current unknown when the only evidence orders the gone draft after both live drafts', () => {
  const docs = chain.slice(0, 3).map((doc) => ({ ...doc, gone: doc.docId === 'c' }));
  const decision = { ...revisions('a', 'b', 'c'), latestVersionId: 'c', order: [['a', 'c'], ['b', 'c']] } as const;
  const [family] = families(docs, [], [decision]);
  expect(family.latestVersionId).toBeUndefined();
  expect(family.drafts.some(({ current }) => current)).toBe(false);
});

it('uses the lone live version when the saved latest is gone and there is no saved order', () => {
  const docs = [chain[0], { ...chain[1], gone: true }];
  const [family] = families(docs, [], [{ ...revisions('a', 'b'), latestVersionId: 'b' }]);
  expect(family.latestVersionId).toBe('a');
  expect(family.drafts.map(({ current }) => current)).toEqual([true, false]);
});

const incomparable = { ...revisions('a', 'b', 'c'), order: [['a', 'b'], ['a', 'c']] } as const;

it('uses the saved order when a family with no saved latest loses one of its two newest versions', () => {
  const docs = [chain[0], { ...chain[1], gone: true }, chain[2]];
  const [family] = families(docs, [], [incomparable]);
  expect(family.drafts.filter(({ current }) => current).map(({ docId }) => docId)).toEqual(['c']);
});

it('leaves a family with no saved latest and nothing gone without a current draft', () => {
  const [family] = families(chain.slice(0, 3), [], [incomparable]);
  expect(family.drafts.some(({ current }) => current)).toBe(false);
});

it('uses the saved order among the remaining versions after a member is removed from the roster', () => {
  const docs = [chain[0], chain[2], { ...chain[3], gone: true }];
  const [family] = families(docs, [], [fork]);
  expect(family.latestVersionId).toBe('c');
  expect(family.drafts.filter(({ current }) => current).map(({ docId }) => docId)).toEqual(['c']);
});

it('leaves current unset when the saved order cannot separate the remaining versions', () => {
  const docs = [chain[0], chain[1], { ...chain[3], gone: true }];
  const [family] = families(docs, [], [fork]);
  expect(family.latestVersionId).toBeUndefined();
  expect(family.drafts.some(({ current }) => current)).toBe(false);
});

it('uses the next live version in a 2,000-draft family with several newest drafts gone', () => {
  const docs = Array.from({ length: 2000 }, (_, index) => ({
    ...draft(String(index), `Terms ${index}.pdf`), gone: index === 1000 || index >= 1996,
  }));
  const ids = docs.map(({ docId }) => docId);
  const order = ids.slice(1).map((newer, index) => [ids[index], newer] as const);
  const decision = { ...revisions(...ids), latestVersionId: '1999', order };
  const start = performance.now();
  const [family] = families(docs, [], [decision]);
  expect(performance.now() - start).toBeLessThan(1000);
  expect(family.latestVersionId).toBe('1995');
  expect(family.drafts).toHaveLength(2000);
  expect(family.drafts.filter(({ gone }) => gone).map(({ docId }) => docId)).toEqual([
    '1000', '1996', '1997', '1998', '1999',
  ]);
  expect(family.drafts.filter(({ current }) => current).map(({ docId }) => docId)).toEqual(['1995']);
});

it('uses the lone live version after unlinking a member of the saved roster', () => {
  const docs = [chain[0], chain[2], { ...chain[3], gone: true }];
  const [family] = families(docs, [link('a', null)], [fork]);
  expect(family.latestVersionId).toBe('c');
  expect(family.drafts.map(({ current }) => current)).toEqual([true, false]);
});
