// @vitest-environment node
import { expect, it } from 'vitest';
import type { DocRecord } from '../../src/backend/documents';
import { evidenceOf } from '../../src/backend/familyEvidence';

const view = { sight: new Map(), closed: new Set<string>() };

function doc(docId: string, rel = docId + '.pdf', fields: Partial<DocRecord> = {}) {
  const name = rel.split('/').at(-1)!;
  return evidenceOf({ docId, hash: docId, name, folder: '', rel, size: 10, ...fields }, view, {
    order: 'mdy', lastCompactYear: 2027,
  })!;
}

// Provisional fixture budget. Task 8 measures the room budget.
const PROVISIONAL_FIXTURE_MS = 2000;

const propose = async () => (await import('../../src/backend/familyGroups')).proposeGroups;

it.each([100, 300, 2000])('keeps dated lineage amid %i documents sharing vocabulary', async (length) => {
  const proposeGroups = await propose();
  const docs = Array.from({ length }, (_, index) => doc('other' + index, `Area${index}/File${index}.pdf`, {
    words: Array.from({ length: 30 }, (_, offset) => 'term' + ((index * 30 + offset) % 200)),
  }));
  docs.push(doc('a', 'Harbor/12312024/Signed.pdf', { words: ['term0'] }));
  docs.push(doc('b', 'Harbor/01312025/Marked.pdf', { words: ['term1'] }));
  const result = proposeGroups(docs);
  expect(result.pairs).toContainEqual(['a', 'b']);
});

it('nominates documents with the same words once and leaves unrelated word sets alone', async () => {
  const proposeGroups = await propose();
  const docs = Array.from({ length: 20 }, (_, index) => doc(String(index), `Area${index}/${index}.pdf`, {
    words: index < 2 ? ['zircon', 'zircon', 'copper'] : Array.from({ length: 6 }, (_, word) => `w${index}x${word}`),
  }));
  expect(proposeGroups(docs).pairs).toEqual([['0', '1']]);
});

it('preserves all nominated word and structural edges in ID order', async () => {
  const proposeGroups = await propose();
  const docs = [
    doc('a', 'A/a.pdf', { words: ['zircon', 'copper'] }),
    doc('b', 'B/b.pdf', { words: ['zircon', 'copper'] }),
    doc('c', 'C/c.pdf', { words: ['zircon', 'copper'] }),
    doc('d', 'D/d.pdf', { words: ['zircon', 'copper'] }),
    doc('e', 'E/a.docx'),
    ...Array.from({ length: 16 }, (_, index) => doc(`other${index}`)),
  ];
  const pairs = [['a', 'b'], ['a', 'c'], ['a', 'd'], ['a', 'e'], ['b', 'c'], ['b', 'd'], ['c', 'd']];
  expect(proposeGroups(docs).pairs).toEqual(pairs);
  expect(proposeGroups([...docs].reverse()).pairs).toEqual(pairs);
});

it.each([
  ['dated siblings', ['Harbor/01 12312024/Signed.pdf', 'Harbor/01 01312025/Marked.docx'], [['a', 'b']]],
  ['dated siblings with renditions', [
    'Harbor/01 12312024/Alpha.docx', 'Harbor/01 12312024/Alpha.pdf',
    'Harbor/01 01312025/Beta.docx', 'Harbor/01 01312025/Beta.pdf',
  ], [['a', 'b', 'c', 'd']]],
  ['deep branches with renditions', [
    'Bay/2024-12-31/Set/One.docx', 'Bay/2024-12-31/Set/One.pdf',
    'Bay/2025-01-31/Set/Two.docx', 'Bay/2025-01-31/Set/Two.pdf',
  ], [['a', 'b', 'c', 'd']]],
  ['assorted dated siblings', [
    'Grove/2024-12-31/Meridian.pdf', 'Grove/2025-01-31/Meridian.docx',
    'Grove/2024-12-31/Beacon.pdf', 'Grove/2025-01-31/Beacon.docx',
  ], [['a', 'b'], ['c', 'd']]],
  ['deep dated ancestors', [
    'Orchard/Run 2024-12-31/Finch/Set 2024-12-30/One.pdf',
    'Orchard/Run 2025-01-31/Finch/Set 2025-01-30/Two.pdf',
  ], [['a', 'b']]],
  ['flat filenames with dates', ['Nacre 2024-12-31.pdf', 'Nacre 2025-01-31.docx'], [['a', 'b']]],
] as const)('proposes groups in %s', async (_layout, paths, groups) => {
  const proposeGroups = await propose();
  expect(proposeGroups(paths.map((rel, index) => doc('abcd'[index], rel))).groups).toEqual(groups);
});

it('keeps a dated lineage when a rendition also has a differently named copy', async () => {
  const proposeGroups = await propose();
  const docs = [
    doc('a', 'Harbor/2024-12-31/Alpha.docx', {
      copies: [{ folder: '', rel: 'Harbor/2024-12-31/Archive.docx', name: 'Archive.docx' }],
    }),
    doc('b', 'Harbor/2024-12-31/Alpha.pdf'),
    doc('c', 'Harbor/2025-01-31/Beta.pdf'),
  ];
  expect(proposeGroups([docs[0], docs[2]]).pairs).toEqual([['a', 'c']]);
  expect(proposeGroups(docs).groups).toEqual([['a', 'b', 'c']]);
});

it('keeps assorted documents separate across dated branches with renditions', async () => {
  const proposeGroups = await propose();
  const docs = ['2024-12-31', '2025-01-31'].flatMap((date, index) =>
    ['Alpha', 'Beta'].flatMap((name) => ['docx', 'pdf'].map((extension) =>
      doc(name + index + extension, `Grove/${date}/${name}.${extension}`))));
  expect(proposeGroups(docs).groups).toEqual([
    ['Alpha0docx', 'Alpha0pdf', 'Alpha1docx', 'Alpha1pdf'],
    ['Beta0docx', 'Beta0pdf', 'Beta1docx', 'Beta1pdf'],
  ]);
});

it('uses copy paths, stated lineage and property titles while excluding equal hashes', async () => {
  const proposeGroups = await propose();
  const docs = [
    doc('a', 'Elsewhere/One.pdf', { copies: [{ folder: 'Room', rel: 'Quartz.pdf', name: 'Quartz.pdf' }] }),
    doc('b', 'Room/Quartz.docx'),
    doc('copy', 'Room/Quartz.pdf', { hash: 'a' }),
    doc('c', 'C/Three.pdf', { stated: { version: { page: 1, quote: 'Iteration 1' } } }),
    doc('d', 'D/Four.pdf', { stated: { version: { page: 1, quote: 'Iteration 2' } } }),
    doc('e', 'E/Five.pdf', { properties: { Title: 'Harbor' } }),
    doc('f', 'F/Six.pdf', { properties: { Title: 'Harbor' } }),
  ];
  expect(proposeGroups(docs).pairs).toEqual([['a', 'b'], ['c', 'd'], ['e', 'f']]);
});

it('proposes maximal cliques without merging a chain or discarding overlapping cliques', async () => {
  const proposeGroups = await propose();
  const docs = [
    doc('a', 'One.pdf', { properties: { Title: 'Indigo' } }),
    doc('b', 'One.docx', { properties: { Title: 'Indigo' } }),
    doc('c', 'One.odt', { properties: { Title: 'Jade' } }),
    doc('d', 'Two.pdf', { properties: { Title: 'Jade' } }),
    doc('e', 'Two.docx', { properties: { Title: 'Copper' } }),
  ];
  expect(proposeGroups(docs).groups).toEqual([['a', 'b', 'c'], ['c', 'd'], ['d', 'e']]);
});

it('requires a nominated rendition pair for each edge between collapsed versions', async () => {
  const { revisionGroups } = await import('../../src/backend/familyGroups');
  const versions = [['a', 'a-pdf'], ['b', 'b-pdf'], ['c'], ['d']];
  const pairs = [['a-pdf', 'b'], ['b-pdf', 'c'], ['c', 'd']] as const;
  expect(revisionGroups(pairs, versions)).toEqual([['a', 'b'], ['b', 'c'], ['c', 'd']]);
});

it('keeps dense word and separate structural nominations among 2,000 documents', async () => {
  const proposeGroups = await propose();
  const docs = Array.from({ length: 1998 }, (_, index) => doc(String(index), `Area${index}/${index}.pdf`, {
    words: index < 200 ? ['dense', 'denseagain'] : undefined,
  }));
  docs.push(doc('a', 'Quiet.pdf'), doc('b', 'Quiet.docx'));
  const start = performance.now();
  const { groups } = proposeGroups(docs);
  expect(groups.map((group) => group.length)).toEqual([200, 2]);
  expect(performance.now() - start).toBeLessThan(PROVISIONAL_FIXTURE_MS);
});

it('retains both candidate comparison sides and the direction of a smaller contained file', async () => {
  const proposeGroups = await propose();
  const docs = [
    doc('a', 'Nacre 2024-12-31.pdf', { words: ['zircon', 'copper'], pages: 40 }),
    doc('b', 'Nacre 2025-01-31.pdf', { words: ['zircon', 'garnet'], pages: 40 }),
    doc('full', 'Nacre.docx', { words: ['zircon', 'garnet', 'copper'], tracked: 12, pages: 40 }),
    doc('excerpt', 'Nacre 2025-02-01.pdf', { words: ['zircon'], pages: 3 }),
  ];
  expect(proposeGroups(docs).comparisonPairs).toEqual([
    ['excerpt', 'a'], ['excerpt', 'b'], ['excerpt', 'full'], ['full', 'a'], ['full', 'b'],
  ]);
});

it('nominates all four word-only revisions', async () => {
  const nominate = await propose();
  const drafts = Array.from({ length: 4 }, (_, index) => doc('rev' + index, 'Draft' + index + '.pdf', {
    words: ['repayment'],
  }));
  const room = [...drafts, ...Array.from({ length: 17 }, (_, index) => doc('other' + index))];
  expect(nominate(room).groups).toContainEqual(['rev0', 'rev1', 'rev2', 'rev3']);
});

it('nominates word-only pairs in a ten-document room', async () => {
  const nominate = await propose();
  const docs = Array.from({ length: 10 }, (_, index) => doc(String(index), undefined, {
    words: index < 3 ? ['repayment'] : [],
  }));
  expect(nominate(docs).pairs).toEqual([['0', '1'], ['0', '2'], ['1', '2']]);
});

it.each([109, 2000])('nominates all %i same-name revisions across folders', async (count) => {
  const nominate = await propose();
  const docs = Array.from({ length: count }, (_, index) => doc(String(index), index + '/Agreement.pdf'));
  const { groups, pairs } = nominate(docs);
  expect(groups.map((group) => group.length)).toEqual([count]);
  expect(pairs).toHaveLength(count * (count - 1) / 2);
});

it('keeps nominating revisions when only one of them has been described', async () => {
  const proposeGroups = await propose();
  const words = Array.from({ length: 30 }, (_, index) => `shared${index}`);
  const docs = [
    doc('a', 'One/a.pdf', { words, summary: 'Credit facility terms and repayment schedule', keywords: ['facility'] }),
    doc('b', 'Two/b.pdf', { words: [...words.slice(0, 28), 'other1', 'other2'] }),
    ...Array.from({ length: 18 }, (_, index) => doc(`x${index}`, `Area${index}/x.pdf`, {
      words: Array.from({ length: 30 }, (_, word) => `x${index}w${word}`),
    })),
  ];
  expect(proposeGroups(docs).pairs).toContainEqual(['a', 'b']);
});
