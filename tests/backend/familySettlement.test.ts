// @vitest-environment node
import { expect, it } from 'vitest';
import type { ChangeList } from '../../src/backend/convert';
import type { DocRecord } from '../../src/backend/documents';
import { evidenceOf } from '../../src/backend/familyEvidence';
import { families } from '../../src/backend/families';
import { parseFamilyLine } from '../../src/backend/familyJournal';
import { revisions as revisionDecision, storedOutcome } from './comparisonFixture';
import { proposeGroups } from '../../src/backend/familyGroups';
import { candidatePairKey } from '../../src/backend/meaningSearch';

const terms = Array.from({ length: 30 }, (_, index) => 'clause' + index);
const body = terms.join(' ');
const empty: ChangeList = { complete: true, tracked: 0, passages: [] };
const deletion: ChangeList = {
  complete: true, tracked: 1,
  passages: [{
    before: 'additional deleted wording', after: '',
    changes: [{ kind: 'delete', by: '', at: '', text: 'additional deleted wording' }],
  }],
};
const pair = ['a', 'b'] as const;
const signed = { version: { page: 1, quote: 'Edition 1' }, date: { page: 1, quote: '2025-05-01' } };

function doc(docId: string, rel: string, fields: Partial<DocRecord> = {}) {
  return evidenceOf({
    docId, rel, name: rel.split('/').at(-1)!, hash: docId, folder: '', size: 10, words: terms, ...fields,
  }, { sight: new Map(), closed: new Set() }, { order: 'mdy', lastCompactYear: null })!;
}

async function renditions(options: {
  left?: Partial<DocRecord>; right?: Partial<DocRecord>; text?: string; markup?: ChangeList;
  confirmed?: boolean; pageTexts?: { left: string[]; right: string[] };
} = {}) {
  const { readFamilyPairs, groupRenditions } = await import('../../src/backend/familySettlement');
  const docs = [
    doc('a', 'Room/Report.docx', { pages: 10, ...options.left }),
    doc('b', 'Room/Report.pdf', { pages: 9, ...options.right }),
  ];
  const checked = await readFamilyPairs(docs, [pair], {
    text: async (id) => {
      const pages = (id === 'a' ? options.pageTexts?.left : options.pageTexts?.right) ?? null;
      return { text: pages?.join(' ') ?? (id === 'a' ? body : options.text ?? body), pages };
    },
    markup: async (id) => id === 'a' ? options.markup ?? empty : null,
  });
  return groupRenditions(docs, checked, {
    confirmed: new Set(options.confirmed ? [candidatePairKey(pair)] : []),
  });
}

it('retains both clean rendition IDs across a neutral pagination difference', async () => {
  const fields = { stated: signed };
  expect(await renditions({ left: fields, right: fields })).toMatchObject({
    versions: [['a', 'b']], comparisonPairs: [],
  });
});

it('checks a properties-free and undescribed slice confirmation with unknown Word coverage', async () => {
  const left = { pages: undefined };
  expect(await renditions({ left })).toMatchObject({ versions: [['a'], ['b']] });
  expect(await renditions({ left, confirmed: true })).toMatchObject({
    versions: [['a', 'b']], comparisonPairs: [],
  });
});

const retainedPages = Array.from({ length: 9 }, (_, index) => terms.slice(index * 3, index * 3 + 3).join(' '));

it.each<[string, Parameters<typeof renditions>[0]]>([
  ['page share', { right: { pages: 2 } }],
  ['verified changed subset within the page ratio', {
    pageTexts: { left: [...retainedPages, 'appendix'], right: retainedPages },
  }],
  ['stored markup count', { left: { tracked: 1 } }],
  ['a deletion visible only in the tracked list', { markup: deletion }],
  ['strict excess among the top words', { left: { words: [...terms, 'amendment', 'payment', 'interest'] } }],
  ['full comparison with excess text at equal page count', {
    right: { pages: 10 }, text: body + ' additional deleted wording repeated across the agreement',
  }],
])('routes %s to comparison review even on confirmation', async (_signal, options) => {
  const result = await renditions({ ...options, confirmed: true });
  expect(result.versions).not.toContainEqual(['a', 'b']);
  expect(result.comparisonPairs.length).toBeGreaterThan(0);
});

it.each([
  ['version', { stated: { ...signed, version: { page: 1, quote: 'Edition 2' } } }],
  ['date', { stated: { ...signed, date: { page: 1, quote: '2025-05-02' } } }],
  ['title', { properties: { Title: 'Another report' } }],
] as const)('blocks a checked rendition claim with a conflicting %s', async (_signal, right) => {
  expect(await renditions({
    left: { pages: undefined, stated: signed, properties: { Title: 'Report' } }, right, confirmed: true,
  })).toMatchObject({ versions: [['a'], ['b']] });
});

it('does not treat identical top terms as actual text agreement', async () => {
  expect(await renditions({ text: [...terms].reverse().join(' '), confirmed: true })).toMatchObject({
    versions: [['a'], ['b']],
  });
});

it('requires independent evidence to nominate a comparison when markup is present', async () => {
  const result = await renditions({
    left: { tracked: 1 }, text: [...terms].reverse().join(' '), confirmed: true,
  });
  expect(result).toMatchObject({ versions: [['a'], ['b']], comparisonPairs: [] });
});

it('checks only nominated, visible, distinct documents and keeps failed text unknown', async () => {
  const { readFamilyPairs, settleFamilies } = await import('../../src/backend/familySettlement');
  const docs = [doc('a', 'A.docx'), doc('b', 'A.pdf'), doc('other', 'B.pdf'), doc('copy', 'A.pdf', { hash: 'a' })];
  const reads: string[] = [];
  const checked = await readFamilyPairs(docs, [pair, ['a', 'copy'], ['a', 'hidden']], {
    text: async (id) => {
      reads.push(id);
      if (id === 'b') throw new Error('read failed');
      return { text: body, pages: null };
    },
    markup: async (id) => {
      reads.push(id);
      return empty;
    },
  });
  expect(reads.sort()).toEqual(['a', 'a', 'b', 'b']);
  expect(checked[0][1].text).toBeNull();
  expect(settleFamilies(docs, checked, new Map()).groups).toEqual([]);
});

async function revisions(
  paths: string[], fields: Record<string, Partial<DocRecord>> = {}, confirmed?: ReadonlySet<string>,
) {
  const { readFamilyPairs, settleFamilies } = await import('../../src/backend/familySettlement');
  // Each revision numbers its own version, the only text-independent order that settles without the model (#2098).
  const docs = paths.map((rel, index) => doc('abcd'[index], rel, {
    stated: { version: { page: 1, quote: (index < 2 ? 'Edition ' : 'Schedule ') + (index % 2 + 1) } },
    ...fields['abcd'[index]],
  }));
  const checked = await readFamilyPairs(docs, proposeGroups(docs).pairs, {
    text: async (id) => ({ text: body + ' changed provision ' + id, pages: null }),
    markup: async () => null,
  });
  return settleFamilies(docs, checked, new Map(), { confirmed });
}

it.each([
  ['one file per date', ['Area/2025-01-01/One.pdf', 'Area/2025-02-01/Two.docx'], {}],
  ['assorted files per date', [
    'Area/2025-01-01/One.pdf', 'Area/2025-02-01/One.docx',
    'Area/2025-01-01/Two.pdf', 'Area/2025-02-01/Two.docx',
  ], { c: { words: ['unrelated', 'other'] }, d: { words: ['unrelated', 'other'] } }],
])('settles format-independent revisions with no embeddings in %s', async (_layout, paths, fields) => {
  expect((await revisions(paths, fields)).groups).toContainEqual({
    status: 'family', versions: [['a'], ['b']], latest: 'b', order: [['a', 'b']],
  });
});

it('leaves a shared template with insufficient word agreement unclear', async () => {
  const paths = ['Area/2025-01-01/One.pdf', 'Area/2025-02-01/One.docx'];
  const result = await revisions(paths, { b: { words: [...terms.slice(0, 15), 'waterfall', 'interest'] } });
  expect(result.groups).toEqual([{ status: 'unclear', versions: [['a'], ['b']] }]);
});

it('blocks conflicting strong order and leaves latest unknown', async () => {
  const paths = ['Area/2025-01-01/One.pdf', 'Area/2025-02-01/One.docx'];
  const result = await revisions(paths, {
    a: { stated: { date: { page: 1, quote: '2025-04-01' } } },
    b: { stated: { date: { page: 1, quote: '2025-03-01' } } },
  });
  expect(result.groups).toEqual([{ status: 'unclear', versions: [['a'], ['b']] }]);
});

it('excludes a comparison from ordinary family membership and latest', async () => {
  const result = await revisions([
    'Area/2025-01-01/One.pdf', 'Area/2025-02-01/One.docx', 'Area/2025-03-01/One.docx',
  ], { c: { tracked: 1 } });
  expect(result.groups).toEqual([{
    status: 'family', versions: [['a'], ['b']], latest: 'b', order: [['a', 'b']],
  }]);
  expect(result.comparisonPairs).toContainEqual(['c', 'b']);
});

it('retains a verified rendition when a neighbouring revision remains unclear', async () => {
  const { readFamilyPairs, settleFamilies } = await import('../../src/backend/familySettlement');
  const docs = [
    doc('a', 'Report.docx', { stated: signed }),
    doc('b', 'Report.pdf', { stated: signed }),
    doc('c', 'Next/Report.pdf', { words: ['different'], pages: 10 }),
  ];
  const checked = await readFamilyPairs(docs, proposeGroups(docs).pairs, {
    text: async () => ({ text: body, pages: null }),
    markup: async (id) => id === 'a' ? empty : null,
  });
  const settled = settleFamilies(docs, checked, new Map());
  expect(settled.groups).toMatchObject([{ status: 'unclear' }]);
  expect(settled.decisions).toMatchObject([{ versions: [{ renditions: ['a', 'b'] }] }]);
});

it('settles checked revisions without requiring a third member’s missing text', async () => {
  const { readFamilyPairs, settleFamilies } = await import('../../src/backend/familySettlement');
  const docs = ['a', 'b', 'c'].map((id, index) => doc(id, id + '.pdf', {
    stated: { version: { page: 1, quote: 'Edition ' + (index + 1) } },
  }));
  const checked = await readFamilyPairs(docs, [pair, ['a', 'c'], ['b', 'c']], {
    text: async (id) => id === 'c' ? null : { text: body, pages: null },
    markup: async () => null,
  });
  expect(settleFamilies(docs, checked, new Map()).decisions).toMatchObject([
    { versions: [{ id: 'a' }, { id: 'b' }], latestVersionId: 'b' },
  ]);
});

it('keeps different borrowers and amounts separate despite identical boilerplate', async () => {
  const boilerplate = body.repeat(10);
  const result = await renditions({
    left: { stated: signed }, right: { stated: signed }, confirmed: true,
    pageTexts: { left: [boilerplate + ' Orion 1000'], right: [boilerplate + ' Atlas 2000'] },
  });
  expect(result.versions).toEqual([['a'], ['b']]);
});

// #2098 Labels that name no order (a draft and an execution version) leave a pair to the model; once it confirms the
// pair, code no longer holds the labels against it, and the dates still order the two.
it('settles a model-confirmed pair whose version labels name no order', async () => {
  const paths = ['Area/2025-01-01/One.pdf', 'Area/2025-02-01/One.docx'];
  const labels = {
    a: { stated: { version: { page: 1, quote: 'Draft version' } } },
    b: { stated: { version: { page: 1, quote: 'Execution version' } } },
  };
  expect((await revisions(paths, labels)).groups).toEqual([{ status: 'unclear', versions: [['a'], ['b']] }]);
  const confirmed = new Set([candidatePairKey(['a', 'b'])]);
  expect((await revisions(paths, labels, confirmed)).groups).toContainEqual({
    status: 'family', versions: [['a'], ['b']], latest: 'b', order: [['a', 'b']],
  });
});

it('replays settled version order from the journal after the newest draft goes missing', async () => {
  const paths = ['Area/2025-01-01/One.pdf', 'Area/2025-02-01/One.docx', 'Area/2025-03-01/One.pdf'];
  const ids = ['a', 'b', 'c'];
  const confirmed = new Set([candidatePairKey(['a', 'c']), candidatePairKey(['b', 'c'])]);
  const { decisions: [decision] } = await revisions(paths, {}, confirmed);
  const docs = ids.map((docId, index) => ({ docId, path: paths[index], gone: docId === 'c' }));
  const outcome = storedOutcome([{ docId: 'a', decision }, { docId: 'b' }, { docId: 'c' }]);
  const line = { ...outcome, v: 1, pc: 'pc', at: '2026-01-01T00:00:00Z' };
  const parsed = parseFamilyLine(JSON.parse(JSON.stringify(line)));
  if (parsed.kind !== 'family') throw new Error('Expected a family outcome');
  expect(parsed.families[0].order).toEqual([['a', 'b'], ['b', 'c']]);
  expect(families(docs, [], parsed.families)[0].latestVersionId).toBe('b');
});

it('parses a saved order of 5,000 consecutive versions', () => {
  const ids = Array.from({ length: 5000 }, (_, index) => `draft-${index}`);
  const order = ids.slice(1).map((newer, index) => [ids[index], newer] as const);
  const decision = { ...revisionDecision(...ids), order };
  const outcome = storedOutcome(ids.map((docId) => ({ docId })));
  const line = { ...outcome, families: [decision], v: 1, pc: 'pc', at: '2026-01-01T00:00:00Z' };
  expect(parseFamilyLine(line)).toMatchObject({ families: [{ order }] });
});

it('rejects a back edge that closes a cycle through consecutive versions', () => {
  const order = [['a', 'b'], ['b', 'c'], ['c', 'a']] as const;
  const decision = { ...revisionDecision('a', 'b', 'c'), order } as const;
  const outcome = storedOutcome([{ docId: 'a', decision }, { docId: 'b' }, { docId: 'c' }]);
  expect(() => parseFamilyLine({ ...outcome, v: 1, pc: 'pc', at: '2026-01-01T00:00:00Z' }))
    .toThrow('Invalid family outcome membership');
});

it('rejects a saved order that names a document outside its family versions', () => {
  const decision = { ...revisionDecision('a', 'b'), order: [['a', 'outside']] } as const;
  const outcome = storedOutcome([{ docId: 'a', decision }, { docId: 'b' }, { docId: 'outside' }]);
  expect(() => parseFamilyLine({ ...outcome, v: 1, pc: 'pc', at: '2026-01-01T00:00:00Z' }))
    .toThrow('Invalid family outcome membership');
});

it('rejects a saved order that puts a version before itself', () => {
  const decision = { ...revisionDecision('a', 'b'), order: [['a', 'b'], ['b', 'b']] } as const;
  const outcome = storedOutcome([{ docId: 'a', decision }, { docId: 'b' }]);
  expect(() => parseFamilyLine({ ...outcome, v: 1, pc: 'pc', at: '2026-01-01T00:00:00Z' }))
    .toThrow('Invalid family outcome membership');
});

