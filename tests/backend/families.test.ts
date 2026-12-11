// @vitest-environment node
import { expect, it } from 'vitest';
import { families, type Draft } from '../../src/backend/families';
import type { LinkRead } from '../../src/backend/familyLinks';

function draft(docId: string, path: string, same: string[] = []): Draft {
  return { docId, path, relations: { same, reason: 'Same clauses and parties' } };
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
  draft('a', 'Terms.docx', ['b', 'absent']),
  draft('b', 'Finance/another name.pdf'),
  draft('c', 'Finance/Third.pdf', ['b', 'd']),
  draft('d', '@attachments/deal/pc/Last.pdf'),
];
const members = (groups: ReturnType<typeof families>) =>
  groups.map(({ drafts }) => drafts.map(({ docId }) => docId).sort()).sort();

it('unions directional proposals transitively across paths without reviving unknown IDs', () => {
  const grouped = families(chain);
  expect(members(grouped)).toEqual([['a', 'b', 'c', 'd']]);
  expect(grouped[0].name).toBe('Terms.docx / another name.pdf / Third.pdf / Last.pdf');
});

it('cuts both incoming and outgoing edges when a bridge is set alone', () => {
  expect(members(families(chain, [link('b', null)]))).toEqual([['c', 'd']]);
  expect(members(families(chain, [link('c', null)]))).toEqual([['a', 'b']]);
});

it('cuts a moved bridge and leaves separate linked groups with their own keys', () => {
  const docs = [...chain, draft('e', 'E.pdf', ['a']), draft('f', 'F.pdf', ['b'])];
  const links = [link('b', 'first'), link('e', 'first', true), link('c', 'second'), link('f', 'second')];
  const grouped = families(docs, links);
  expect(members(grouped)).toEqual([['b', 'e'], ['c', 'f']]);
  expect(grouped.find(({ name }) => name === 'E.pdf')).toMatchObject({ key: 'first', selectedDocId: 'e' });
});

it('keeps the automatic graph when the proposed linked group has competing currents', () => {
  expect(members(families(chain, [link('b', 'broken', true), link('c', 'broken', true)])))
    .toEqual([['a', 'b', 'c', 'd']]);
});

it('keeps gone drafts but does not infer family membership from names', () => {
  const docs = [
    { ...chain[0], gone: true, path: 'Renamed.pdf' }, chain[1],
    draft('x', 'Credit Agreement v1.pdf'), draft('y', 'Credit Agreement v2.pdf'),
  ];
  expect(members(families(docs))).toEqual([['a', 'b']]);
});

it('groups separate agreements in a mixed folder without using a comparison as a bridge', () => {
  const docs = [
    draft('a', 'Credit Agreements/A.pdf', ['b', 'comparison']),
    draft('b', 'Credit Agreements/B.pdf'),
    draft('c', 'Credit Agreements/C.pdf', ['d']),
    draft('d', 'Credit Agreements/D.pdf'),
    {
      ...draft('comparison', 'Credit Agreements/E.pdf'),
      relations: { same: ['b', 'c'], comparison: { revised: 'b', original: 'a' }, reason: 'Marked changes' },
    },
  ];
  expect(members(families(docs))).toEqual([['a', 'b'], ['c', 'd']]);
});

it('assembles a 40-draft family among 2,000 documents in under a second', () => {
  const docs = Array.from({ length: 2000 }, (_, index) =>
    draft(String(index), `Mixed/File ${index}.pdf`, index < 39 ? [String(index + 1)] : []));
  const start = performance.now();
  const grouped = families(docs);
  expect(performance.now() - start).toBeLessThan(1000);
  expect(grouped.map(({ drafts }) => drafts.length)).toEqual([40]);
});

it('labels automatic families with their shared name after removing written dates', () => {
  const grouped = families([
    draft('a', 'Archive/Nacre 2024-12-31.pdf', ['b']),
    draft('b', 'Archive/Nacre 2025-01-31.docx'),
  ]);
  expect(grouped[0].name).toBe('Nacre');
});
