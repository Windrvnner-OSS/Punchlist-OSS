// @vitest-environment node
import { revisions } from './comparisonFixture';
import { expect, it } from 'vitest';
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
