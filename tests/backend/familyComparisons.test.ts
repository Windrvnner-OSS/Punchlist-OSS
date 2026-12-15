import { expect, it } from 'vitest';
import { cleanDrafts } from '../../src/backend/blacklines';
import { documentJournal } from '../../src/backend/documentJournal';
import { familyRound, familyViews } from '../../src/backend/familyRound';
import { familyLinkId } from '../../src/domain/familyLink';
import { Mem } from '../adapters/memRepo';

const tracked = new Set(['W', 'X', 'P']);
const common = Array.from({ length: 40 }, (_, index) => 'clause' + index);
const before = 'repayment eighteen months';
const after = 'repayment twenty months';
const pages = ['definitions and interpretation', common.join(' '), 'execution and signatures'];
const texts: Record<string, string[]> = {
  X: [...pages, after], Y: [...pages, before + ' ' + after],
  G: [...pages, 'repayment thirty months'],
  A: [...pages, 'repayment twelve months'], B: [...pages, before],
  E: [...pages, before], C: [...pages, after], W: [...pages, after], F: [...pages, before + ' ' + after],
  D: [...pages, after], P: [after], S: [after], Q: [before + ' ' + after],
};

type Options = {
  reply?: (prompt: string) => unknown[];
  incomplete?: boolean;
  deletionOnly?: boolean;
  insertOnly?: boolean;
  // #2098 A whole paragraph inserted or deleted leaves one side of the tracked passage empty.
  emptyBefore?: boolean;
  emptyAfter?: boolean;
  fail?: string;
  failMarkup?: string;
  sharedReadError?: string;
  closed?: string;
  closeBeforeSlice?: string;
  retry?: boolean;
  failRecheck?: string;
  unknownOrder?: boolean;
  changed?: boolean;
  excerpt?: boolean;
  preloaded?: boolean;
  missingPages?: boolean | string;
  ambiguous?: boolean;
};

function addDocuments(journal: ReturnType<typeof documentJournal>, ids: string[], options: Options) {
  const threeDrafts = ids.includes('A');
  const editions: Record<string, number> = { A: 1, B: 2, D: 3, F: 3 };
  // #2098: Pair reads sort by document ID. Assign IDs in room order to exercise both read directions.
  const files = new Map(ids.map((id, index) => [threeDrafts ? String(index + 1) : id, id]));
  const contents = new Map<string, string[]>();
  for (const [docId, id] of files) {
    const name = fileNames[id];
    const source = options.ambiguous && id === 'A' ? 'B' : id;
    const content = options.ambiguous ? [...pages, ...texts[source]] : texts[source];
    const withoutInsertion = options.insertOnly && id === 'E';
    // The inserted or deleted paragraph sits on the last page, so every draft keeps the same page count.
    const body = [...pages, Array.from({ length: 300 }, (_, index) => 'filler' + index).join(' ')];
    const withParagraph = (text: string) => [...body.slice(0, -1), body[body.length - 1] + ' ' + text];
    const paragraphDraft = options.emptyBefore ? (id === 'E' ? body : withParagraph(after))
      : options.emptyAfter ? (id === 'E' ? withParagraph(before) : body) : undefined;
    const trimmed = withoutInsertion || options.deletionOnly && id === 'W' ? [...pages, 'repayment months'] : content;
    contents.set(docId, paragraphDraft ?? trimmed);
    const quote = threeDrafts ? 'Edition ' + editions[id]
      : id === 'G' ? 'Edition 3'
      : id === 'E' && !options.unknownOrder ? 'Edition 1' : 'Edition 2';
    const words = ['P', 'Q', 'S'].includes(id) ? ['repayment'] : [...common, 'repayment'];
    if (options.ambiguous && id === 'A') words.push('eighteen', 'months');
    if (threeDrafts && id === 'F') words.push('eighteen', 'twenty', 'months');
    journal.append('deal', {
      docId, hash: id, name, folder: 'Room', rel: name,
      words,
      pages: content.length, properties: { Title: 'Facility', Author: 'Counsel' },
      summary: 'Facility agreement', stated: { version: { quote, page: 1 } },
      tracked: tracked.has(id) ? 2 : undefined,
      readError: id === options.sharedReadError ? 'Invalid document' : undefined,
    });
  }
  return { files, contents };
}

async function run(ids: string[], options: Options = {}) {
  options = { ...options };
  const shared = new Mem();
  const journal = documentJournal({
    shared, local: new Mem(), installId: 'office', clock: () => '2026-12-09T00:00:00Z',
  });
  const { files, contents } = addDocuments(journal, ids, options);
  const view = familyViews();
  const reads: string[] = [];
  const pageReads: string[] = [];
  const round = () => familyRound({
    read: () => journal.read('deal'), append: (line) => journal.appendFamily('deal', line),
    claim: async (keys) => keys, release: async () => {}, available: async (members) =>
      new Set(members.filter((id) => id !== options.closed && (!reads.length || id !== options.closeBeforeSlice))),
    stopped: () => false,
    sources: {
      text: async (docId, comparisonPages) => {
        const id = files.get(docId)!;
        reads.push(id);
        if (comparisonPages) pageReads.push(id);
        if (id === options.sharedReadError) return null;
        if (id === options.fail || id === options.failRecheck && reads.length > ids.length) {
          throw new Error('text unavailable');
        }
        if (options.excerpt && id === 'S') return { text: pages[0], pages: [pages[0]] };
        const content = options.changed && id === 'S' && reads.length > ids.length ? [before] : contents.get(docId)!;
        const deferred = ['A', 'B', 'D'].includes(id) && !options.preloaded && !comparisonPages;
        const unavailable = id === (options.missingPages === true ? 'A' : options.missingPages);
        return { text: content.join(' '), pages: deferred || unavailable ? null : content };
      },
      markup: async (id) => {
        if (id === options.failMarkup) throw new Error('markup unavailable');
        return tracked.has(id) ? {
          tracked: 2, complete: !options.incomplete, passages: [{
            before: options.emptyBefore ? '' : options.insertOnly ? 'repayment months' : before,
            after: options.emptyAfter ? '' : options.deletionOnly ? 'repayment months' : after,
            changes: options.emptyAfter ? [{ kind: 'delete', by: '', at: '', text: before }]
              : options.emptyBefore ? [{ kind: 'insert', by: '', at: '', text: after }]
              : options.deletionOnly ? [{ kind: 'delete', by: '', at: '', text: 'eighteen' }] : [
              { kind: 'insert', by: '', at: '', text: after },
              ...options.insertOnly ? [] : [{ kind: 'delete' as const, by: '', at: '', text: before }],
            ],
          }],
        } : null;
      },
    },
    model: async () => ({
      retry: { sleep: async () => {} }, input: 100_000, output: 10_000, recordInvented: () => {},
      send: async (prompt) => ({
        text: JSON.stringify({ decisions: { families: [], comparisons: options.reply?.(prompt) ?? [] } }),
      }),
    }),
  }, view);
  await round();
  const first = view(journal.read('deal'));
  if (options.retry) {
    options.fail = undefined;
    options.closed = undefined;
    options.missingPages = false;
    if (options.sharedReadError) {
      const record = journal.read('deal').docs.get(options.sharedReadError)!;
      journal.append('deal', { ...record, readError: null });
      options.sharedReadError = undefined;
    }
    await round();
  }
  const other = documentJournal({
    shared, local: new Mem(), installId: 'home', clock: () => '2026-12-09T00:00:00Z',
  });
  return { first, result: view(journal.read('deal')), peer: view(other.read('deal')), reads, pageReads };
}

it.each([
  [['E', 'C', 'W', 'P'], 'C', 'C'],
  [['E', 'W', 'P'], 'W', 'W'],
  [['E', 'P'], 'P', 'E'],
] as const)('records ordered comparison scopes and latest for %j', async (ids, latest, complete) => {
  const { result, reads } = await run([...ids]);
  const { comparisons } = result.outcomes[0];
  expect(comparisons).toEqual(ids.filter((id) => id === 'W' || id === 'P').map((candidate) => ({
    candidate, scope: candidate === 'W' ? 'full' : 'partial', original: 'E',
    clean: ids.some((id) => id === 'C') ? 'C' : null,
  })));
  expect(result.decisions[0]).toMatchObject({ latestVersionId: latest, lastCompleteVersionId: complete });
  expect(reads.sort()).toEqual([...ids].sort());
});

it('keeps the Edition 2 comparison attached to Edition 1 when Edition 3 is latest', async () => {
  const { result } = await run(['E', 'W', 'G']);
  expect(result.decisions[0].latestVersionId).toBe('G');
  expect(result.outcomes[0].comparisons).toEqual([
    { candidate: 'W', scope: 'full', original: 'E', clean: null },
  ]);
  expect(result.decisions[0].versions).toMatchObject([{ id: 'E', attachments: ['W'] }, { id: 'G' }]);
  expect(cleanDrafts(result.decisions, result.outcomes).get('W')).toBe(false);
});

it('keeps a verified original even when markup cannot establish a newer version', async () => {
  const { result } = await run(['E', 'W'], { deletionOnly: true });
  expect(result.decisions).toMatchObject([{ versions: [{ id: 'E', attachments: ['W'] }] }]);
  expect(result.decisions[0].latestVersionId).toBeUndefined();
  expect(cleanDrafts(result.decisions, result.outcomes).get('W')).toBe(false);
});

it('retains both verified standalone scopes without making a latest version', async () => {
  const { result } = await run(['W', 'P']);
  expect(result.outcomes[0].comparisons).toEqual([
    { candidate: 'W', scope: 'full', original: null, clean: null, bundle: 'W' },
    { candidate: 'P', scope: 'partial', original: null, clean: null, bundle: 'W' },
  ]);
  expect(result.decisions).toEqual([]);
});

it('projects a comparison-backed latest as a distinct pair with its original', () => {
  expect(cleanDrafts([{
    versions: [{ id: 'W', renditions: ['W'], completeness: 'complete', backing: { scope: 'full', original: 'E' } }],
    latestVersionId: 'W',
  }]).get('W')).toEqual({
    kind: 'comparisonBackedLatest', versionId: 'W', originalDocId: 'E', scope: 'full',
  });
});

it('pairs full and changed-pages PDF renditions through the same verified Word sides', async () => {
  const { result } = await run(['E', 'W', 'F', 'P', 'Q']);
  const decision = result.decisions[0];
  expect(decision.latestVersionId).toBe('W');
  expect(decision.versions.at(-1)).toMatchObject({
    renditions: ['W', 'F'], completeness: 'complete',
  });
  expect(decision.versions[0].attachments).toEqual(['W', 'F', 'P', 'Q']);
  expect(result.outcomes[0].comparisons).toEqual([
    { candidate: 'W', scope: 'full', original: 'E', clean: null, renditions: ['W', 'F'] },
    { candidate: 'P', scope: 'partial', original: 'E', clean: null, renditions: ['P', 'Q'] },
  ]);
  const pairs = cleanDrafts(result.decisions, result.outcomes);
  expect(pairs.get('Q')).toEqual({
    kind: 'comparisonBackedLatest', versionId: 'W', originalDocId: 'E', scope: 'partial',
  });
});

it('checks both distinct clean side pages to pair an unmarked comparison PDF', async () => {
  const { result } = await run(['E', 'C', 'F', 'Q']);
  expect(result.outcomes[0].comparisons).toEqual([
    { candidate: 'F', scope: 'full', original: 'E', clean: 'C' },
    { candidate: 'Q', scope: 'partial', original: 'E', clean: 'C' },
  ]);
});

it.each([{ incomplete: true }, { unknownOrder: true }])('requires complete markup and order (%j)', async (opts) => {
  const { result } = await run(['E', 'P'], opts);
  expect(result.decisions).toEqual([]);
  expect(cleanDrafts(result.decisions, result.outcomes).get('P')).toBeNull();
});

it('settles the clean pair while W has a shared read error', async () => {
  const { first, result, peer } = await run(['E', 'C', 'W'], { sharedReadError: 'W', retry: true });
  expect(first.decisions).toEqual((await run(['E', 'C'])).result.decisions);
  expect(first.decisions[0].latestVersionId).toBe('C');
  expect(first.outcomes[0].comparisons).toEqual([]);
  expect(result.outcomes[0].comparisons).toEqual([{ candidate: 'W', scope: 'full', original: 'E', clean: 'C' }]);
  expect(peer.outcomes).toEqual(result.outcomes);
});

it.each([{ fail: 'W' }, { closed: 'W' }])('settles the clean versions before W is available (%j)', async (state) => {
  const { first, result, peer } = await run(['E', 'C', 'W'], { ...state, retry: true });
  expect(first.decisions[0].latestVersionId).toBe('C');
  expect(result.decisions[0].latestVersionId).toBe('C');
  expect(result.outcomes[0].comparisons).toEqual([{ candidate: 'W', scope: 'full', original: 'E', clean: 'C' }]);
  expect(peer.outcomes).toEqual(result.outcomes);
});

it.each([['W', 'X'], ['F', 'Y']])('attaches distinct comparisons %s and %s separately', async (left, right) => {
  const { result, peer } = await run(['E', 'C', left, right]);
  expect(result.outcomes[0].comparisons).toEqual([left, right].map((candidate) => ({
    candidate, scope: 'full', original: 'E', clean: 'C',
  })));
  expect([...cleanDrafts(peer.decisions, peer.outcomes)]).toEqual([[left, 'C'], [right, 'C']]);
});

it('retains all matching PDF copies of a verified Word comparison', async () => {
  const { result } = await run(['E', 'C', 'W', 'F', 'Y']);
  expect(result.outcomes[0].comparisons).toEqual([
    { candidate: 'W', scope: 'full', original: 'E', clean: 'C', renditions: ['W', 'F'] },
    { candidate: 'Y', scope: 'full', original: 'E', clean: 'C' },
  ]);
  const pairs = cleanDrafts(result.decisions, result.outcomes);
  expect(['W', 'F', 'Y'].map((id) => pairs.get(id))).toEqual(['C', 'C', 'C']);
});

it('retains the original without treating an unread clean candidate as absent', async () => {
  const { result } = await run(['E', 'C', 'W'], { sharedReadError: 'C' });
  expect(result.outcomes[0]?.comparisons).toEqual([{ candidate: 'W', scope: 'full', original: 'E', clean: null }]);
  expect(result.decisions[0]?.latestVersionId).toBeUndefined();
});

it('retains a verified proposal when a neighboring draft fails on recheck', async () => {
  const { result } = await run(['S', 'C', 'E'], { failRecheck: 'E', reply: () => [proposal] });
  expect(result.outcomes[0].comparisons).toEqual([{ candidate: 'S', scope: 'partial', original: null, clean: 'C' }]);
});

it('keeps clean drafts when a proposed attachment fails on recheck', async () => {
  const { result } = await run(['S', 'C', 'E'], { failRecheck: 'S', reply: () => [proposal] });
  expect(result.outcomes.flatMap(({ comparisons }) => comparisons)).toEqual([]);
  expect(result.decisions[0].versions.map(({ id }) => id).sort()).toEqual(['C', 'E']);
});

it('keeps clean drafts when their comparison markup fails', async () => {
  const { result } = await run(['E', 'W', 'C'], { failMarkup: 'W' });
  expect(result.outcomes.flatMap(({ comparisons }) => comparisons)).toEqual([]);
  expect(result.decisions[0].versions.map(({ id }) => id).sort()).toEqual(['C', 'E']);
});

it('keeps a component pending when a required text read fails', async () => {
  const { result } = await run(['E', 'W'], { fail: 'W' });
  expect(result.outcomes).toEqual([]);
});

it.each(['full', 'partial'] as const)('retains a verified %s latest without its original', async (scope) => {
  const { reportCandidates } = await import('../../src/backend/reportsKit');
  const comparison = { docId: 'W', hash: 'W', name: 'x.docx', rel: 'x.docx', folder: 'room', size: 1 };
  const decisions = [{
    versions: [
      { id: 'E', renditions: ['E'], completeness: 'complete' as const },
      { id: 'W', renditions: ['W'], completeness: scope === 'full' ? 'complete' as const : 'partial' as const,
        backing: { scope, original: 'E' } },
    ],
    latestVersionId: 'W', lastCompleteVersionId: scope === 'full' ? 'W' : 'E',
  }];
  const blacklines = cleanDrafts(decisions);
  const input = { where: (doc: typeof comparison) => doc.rel, shut: new Set<string>(), blacklines };
  const reports = reportCandidates([comparison], input, [], decisions);
  expect(reports.docs).toEqual([comparison]);
  expect(reports.familyOf.get('W')?.latestVersionId).toBe('W');
});

const fileNames: Record<string, string> = {
  X: 'other.docx', Y: 'other.pdf', G: 'g.pdf', A: 'first.docx', B: 'second.docx',
  E: 't.pdf', C: 'k.pdf', D: 'aa.docx', W: 'x.docx', F: 'm.pdf', P: 'j.docx', Q: 'b.pdf', S: 's.pdf',
};
const subsets = Array.from({ length: 64 }, (_, mask) => ['D', 'C', 'W', 'F', 'P', 'Q']
  .filter((_, index) => mask & (1 << index)));
const subsetCases = [false, true].flatMap((earlier) => subsets.map((selected) => ({ earlier, selected })));

async function checkedSubset(earlier: boolean, selected: string[]) {
  const { evidenceOf } = await import('../../src/backend/familyEvidence');
  const { cleanFamilyDecision, readFamilyPairs } = await import('../../src/backend/familySettlement');
  const { applyComparisons } = await import('../../src/backend/familyComparisons');
  const ids = earlier ? ['E', ...selected] : selected;
  const evidence = ids.map((docId) => {
    const name = fileNames[docId];
    const quote = docId === 'E' ? 'Edition 1' : 'Edition 2';
    return evidenceOf({
      docId, name, rel: name, hash: docId, folder: 'Room', size: 1, stated: { version: { page: 1, quote } },
    }, { closed: new Set(), sight: new Map() }, { order: 'mdy', lastCompactYear: null })!;
  });
  const pairs = ids.flatMap((left, index) => ids.slice(index + 1).map((right) => [left, right] as const));
  const checked = await readFamilyPairs(evidence, pairs, {
    text: async (id) => ({ text: texts[id === 'D' ? 'C' : id].join(' '), pages: texts[id === 'D' ? 'C' : id] }),
    markup: async (id) => !tracked.has(id) ? null : {
      tracked: 2, complete: true, passages: [{ before, after, changes: [
        { kind: 'insert', by: '', at: '', text: after }, { kind: 'delete', by: '', at: '', text: before },
      ] }],
    },
  });
  const reads = new Map(checked.flat().map((read) => [read.doc.docId, read]));
  const clean = selected.filter((id) => id === 'D' || id === 'C');
  const sides = { original: earlier ? 'E' : null, clean: clean[0] ?? null };
  // This table starts at the checked side-and-scope boundary. Reader recognition is tested separately above.
  const comparisons = selected.filter((id) => id !== 'D' && id !== 'C').flatMap((id) => {
    const read = reads.get(id);
    return read ? [{
      ...sides, read, scope: id === 'W' || id === 'F' ? 'full' as const : 'partial' as const,
      signature: 'verified side pair', mayBackLatest: earlier && clean.length === 0,
    }] : [];
  });
  // A standalone comparison has no nominated pair in a one-file room. Supply its previously verified read here.
  if (ids.length === 1 && !clean.length && !earlier) {
    const witness = await readFamilyPairs([...evidence, { ...evidence[0], docId: 'E', hash: 'E' }], [[ids[0], 'E']], {
      text: async (id) => ({ text: texts[id].join(' '), pages: texts[id] }),
      markup: async () => null,
    });
    comparisons.push({
      ...sides, read: witness[0][0], scope: ['W', 'F'].includes(ids[0]) ? 'full' : 'partial',
      signature: 'verified side pair', mayBackLatest: false,
    });
  }
  const versions = earlier ? [['E'], clean] : [clean];
  const cleanDecisions = clean.length ? [cleanFamilyDecision(versions, clean[0])] : [];
  return applyComparisons(comparisons, cleanDecisions, checked);
}

it.each(subsetCases)('stores checked subset $selected with earlier draft $earlier', async ({ earlier, selected }) => {
  const result = await checkedSubset(earlier, selected);
  const clean = selected.filter((id) => id === 'D' || id === 'C');
  const full = selected.filter((id) => id === 'W' || id === 'F');
  const partial = selected.filter((id) => id === 'P' || id === 'Q');
  const backing = full.length ? full : partial;
  const current = clean.length ? clean : earlier ? backing : [];
  const family = result.families[0];
  expect(family?.latestVersionId).toBe(current[0]);
  expect(family?.versions.find(({ id }) => id === current[0])?.renditions ?? []).toEqual(current);
  expect(family?.lastCompleteVersionId).toBe(clean[0] ?? (earlier && backing.length ? full[0] ?? 'E' : undefined));
  expect(result.comparisons.map(({ scope }) => scope))
    .toEqual([...full.length ? ['full'] : [], ...partial.length ? ['partial'] : []]);
  expect(result.comparisons.flatMap(({ candidate, renditions }) => renditions ?? [candidate]))
    .toEqual([...full, ...partial]);
  for (const comparison of result.comparisons) {
    expect(comparison).toMatchObject({ original: earlier ? 'E' : null, clean: clean[0] ?? null });
  }
  if (earlier && family) expect(family.versions[0].renditions).toEqual(['E']);
});

it('projects identical backing and provenance on both PCs and honors an explicit unlink', async () => {
  const { againstOf } = await import('../../src/backend/blacklines');
  const { result, peer } = await run(['E', 'W', 'P']);
  const records = ['E', 'W', 'P'].map((docId) => ({
    docId, name: fileNames[docId], rel: fileNames[docId], folder: 'Room',
  }));
  for (const room of [result, peer]) {
    const pairs = cleanDrafts(room.decisions, room.outcomes);
    const against = againstOf(records, pairs, [], new Set(), room.decisions, room.outcomes);
    expect([...against]).toEqual([['W', 'own'], ['P', 'own']]);
    const links = [{
      inConflict: false,
      link: {
        id: 'W', docId: 'W', dealId: 'deal', rev: 1, createdAt: '', updatedAt: '',
        mode: 'alone' as const, current: false, family: null,
      },
    }];
    expect(cleanDrafts(room.decisions, room.outcomes, links).get('W')).toBe(false);
  }
});

it('keeps backing out of clean dependency lookup and retains its actual citations', async () => {
  const { cleanRecordsMemo } = await import('../../src/backend/searchMemo');
  const { fitModelCitations } = await import('../../src/backend/fitModelCitations');
  const { result } = await run(['E', 'W', 'P']);
  const pairs = cleanDrafts(result.decisions, result.outcomes);
  const records = ['E', 'W', 'P'].map((docId) => ({
    docId, hash: docId, name: fileNames[docId], rel: fileNames[docId], folder: 'Room', size: 1, pages: 4,
  }));
  expect(cleanRecordsMemo(pairs)(records).size).toBe(0);
  const fitCitations = fitModelCitations({
    cleanOf: () => pairs, records: () => records, where: (rec) => rec.rel, reportInvalid: () => {},
  });
  const resultOfFit = fitCitations('', records.map(({ docId }) => ({ doc: docId, page: 1, quote: 'repayment' })),
    records.map((rec) => ({ dealId: 'deal', rec })));
  expect(resultOfFit.sources.map(({ docId, loc, reading }) => [docId, loc, reading])).toEqual([
    ['E', 'p. 1', undefined], ['W', 'p. 1', true], ['P', 'p. 1', true],
  ]);
});

const proposal = { candidate: 'D1', scope: 'partial', original: null, clean: 'D2' };

it('checks a proposed changed page against the shown draft before storage', async () => {
  const { result, peer } = await run(['S', 'C'], { reply: () => [proposal] });
  const expected = [{ candidate: 'S', scope: 'partial', original: null, clean: 'C' }];
  expect(result.outcomes[0].comparisons).toEqual(expected);
  expect(peer.outcomes[0].comparisons).toEqual(expected);
  expect((await run(['S', 'C'])).result.outcomes[0].comparisons).toEqual([]);
});

it.each([
  ['unshown side', { clean: 'D9' }],
  ['unsupported full scope', { scope: 'full' }],
  ['wrong side role', { original: 'D2', clean: null }],
] as const)('rejects a comparison with %s', async (_, change) => {
  await expect(run(['S', 'C'], { reply: () => [{ ...proposal, ...change }] })).rejects.toThrow();
});

it('skips the slice when incomplete markup leaves no checkable attachment or revision', async () => {
  const prompts: string[] = [];
  await run(['E', 'P'], { incomplete: true, reply: (prompt) => {
    prompts.push(prompt);
    return [];
  } });
  expect(prompts).toHaveLength(0);
});

it.each([
  { ids: ['A', 'B', 'D', 'F'], candidate: '4', original: '2', clean: '3', other: '1' },
  { ids: ['F', 'D', 'B', 'A'], candidate: '1', original: '3', clean: '2', other: '4' },
])('checks a full PDF against three Word revisions in room order $ids', async (room) => {
  const { ids, candidate, original, clean, other } = room;
  const expected = [{ candidate, scope: 'full', original, clean }];
  const control = await run(ids, { preloaded: true });
  expect(control.result.outcomes[0].comparisons).toEqual(expected);
  const { result, peer, reads, pageReads } = await run(ids);
  const outcome = result.outcomes[0];
  expect(reads.slice(0, ids.length)).toEqual(ids);
  expect(outcome.comparisonCandidates).toEqual([other, original, clean].sort().map((side) => [candidate, side]));
  expect(pageReads.sort()).toEqual(['A', 'B', 'D']);
  expect(outcome.comparisons).toEqual(expected);
  expect(peer.outcomes[0].comparisons).toEqual(expected);
});

it('retries the comparison when a competing Word original still lacks pages', async () => {
  const { first, result, peer } = await run(['A', 'B', 'D', 'F'], { missingPages: true, retry: true });
  expect(first.outcomes[0].comparisons).toEqual([]);
  expect(result.outcomes[0].comparisons).toEqual([{ candidate: '4', scope: 'full', original: '2', clean: '3' }]);
  expect(peer.outcomes).toEqual(result.outcomes);
});

it('keeps the PDF unresolved when two original drafts match the changed pages', async () => {
  const { result } = await run(['A', 'B', 'D', 'F'], { ambiguous: true });
  expect(result.outcomes[0].comparisons).toEqual([]);
  expect(result.outcomes[0].comparisonCandidates).toHaveLength(3);
  expect(cleanDrafts(result.decisions, result.outcomes).get('4')).toBeNull();
});

it('rechecks both shown sides of a full PDF against the converted Word pages', async () => {
  const { result, reads } = await run(['E', 'D', 'F'], {
    reply: () => [{ candidate: 'D1', scope: 'full', original: 'D3', clean: 'D2' }],
  });
  expect(result.outcomes[0].comparisons).toEqual([{ candidate: 'F', scope: 'full', original: 'E', clean: 'D' }]);
  expect(reads.filter((id) => id === 'D')).toHaveLength(2);
});

it('rejects an attachment when the re-read no longer contains the proposed page', async () => {
  await expect(run(['S', 'C'], { changed: true, reply: () => [proposal] }))
    .rejects.toThrow('Comparison proposal lacks checked evidence');
});

it('leaves an unchanged excerpt shared by both drafts separate even when one version matches', async () => {
  const { result } = await run(['S', 'C', 'E'], { excerpt: true, reply: () => [proposal] });
  expect(result.outcomes[0].comparisons).toEqual([]);
});

it('keeps verified backing when a different tracked comparison fails to read', async () => {
  const { result } = await run(['E', 'W', 'P'], { sharedReadError: 'P' });
  expect(result.decisions[0].latestVersionId).toBe('W');
});

it('checks each matching PDF even with multiple Word witnesses of the same sides', async () => {
  const { result } = await run(['E', 'W', 'X', 'F']);
  expect(result.decisions[0].versions.at(-1)?.renditions).toEqual(['W', 'F']);
  const pairs = cleanDrafts(result.decisions, result.outcomes);
  expect(pairs.get('F')).toMatchObject({ kind: 'comparisonBackedLatest', originalDocId: 'E' });
});

it('keeps clean drafts when the possible attachment closes before the slice', async () => {
  const { result } = await run(['S', 'C', 'E'], { closeBeforeSlice: 'S' });
  expect(result.outcomes.flatMap(({ comparisons }) => comparisons)).toEqual([]);
  expect(result.decisions[0].versions.map(({ id }) => id).sort()).toEqual(['C', 'E']);
});

it('recognizes an insertion-only comparison against its original draft', async () => {
  const { result } = await run(['E', 'W', 'C'], { insertOnly: true });
  expect(result.outcomes.flatMap(({ comparisons }) => comparisons)).toContainEqual({
    candidate: 'W', scope: 'full', original: 'E', clean: 'C',
  });
});

it('keeps the clean revisions grouped when comparison page coverage is unavailable', async () => {
  const { result } = await run(['A', 'B', 'D', 'F'], { missingPages: true });
  expect(result.decisions.some(({ versions }) => versions.some(({ id }) => id === '3'))).toBe(true);
  expect(result.outcomes.flatMap(({ comparisons }) => comparisons)).toEqual([]);
});

it('retries a changed-pages PDF when its one Word side lacks page coverage', async () => {
  const { first, result } = await run(['D', 'S'], {
    missingPages: 'D', retry: true, reply: (prompt) =>
      prompt.includes('"comparisonPairs":[[') ? [proposal] : [],
  });
  expect(first.outcomes).toEqual([]);
  expect(result.outcomes[0].comparisons).toEqual([
    { candidate: 'S', scope: 'partial', original: null, clean: 'D' },
  ]);
});

it('recognizes a comparison that only inserts a whole paragraph', async () => {
  const { result } = await run(['E', 'W', 'C'], { emptyBefore: true });
  expect(result.outcomes.flatMap(({ comparisons }) => comparisons)).toContainEqual({
    candidate: 'W', scope: 'full', original: 'E', clean: 'C',
  });
});

it('recognizes a comparison that only deletes a whole paragraph', async () => {
  const { result } = await run(['E', 'W', 'C'], { emptyAfter: true });
  expect(result.outcomes.flatMap(({ comparisons }) => comparisons)).toContainEqual({
    candidate: 'W', scope: 'full', original: 'E', clean: 'C',
  });
});

it('keeps a changed-pages Word comparison pending while its page conversion fails', async () => {
  const { first, result } = await run(['E', 'P'], { missingPages: 'P', retry: true });
  expect(first.outcomes.flatMap(({ comparisons }) => comparisons)).toEqual([]);
  expect(result.outcomes.flatMap(({ comparisons }) => comparisons)).toEqual([
    { candidate: 'P', scope: 'partial', original: 'E', clean: null },
  ]);
});

it.each([
  { missing: 'W', linked: false, current: 'B', flags: [false, true, false] },
  { missing: 'B', linked: true, current: 'W', flags: [false, false, true] },
])('uses checked order with missing draft $missing and linked=$linked', async (scenario) => {
  const { missing, linked, current, flags } = scenario;
  const { evidenceOf } = await import('../../src/backend/familyEvidence');
  const { cleanFamilyDecision, readFamilyPairs } = await import('../../src/backend/familySettlement');
  const { applyComparisons } = await import('../../src/backend/familyComparisons');
  const { families } = await import('../../src/backend/families');
  const evidence = ['A', 'B', 'W'].map((docId, index) => {
    const name = fileNames[docId];
    const stated = { version: { page: 1, quote: 'Edition ' + (index + 1) } };
    return evidenceOf({ docId, name, rel: name, hash: docId, folder: 'Room', size: 1, stated },
      { closed: new Set(), sight: new Map() }, { order: 'mdy', lastCompactYear: null })!;
  });
  const checked = await readFamilyPairs(evidence, [['A', 'B'], ['B', 'W']], {
    text: async (id) => ({ text: texts[id].join(' '), pages: texts[id] }),
    markup: async () => null,
  });
  const prior = cleanFamilyDecision([['A'], ['B']], 'B', [['A', 'B']]);
  const result = applyComparisons([{
    read: checked[1][1], original: 'B', clean: null, scope: 'full', signature: 'verified', mayBackLatest: true,
  }], [prior], checked);
  expect(result.families[0].latestVersionId).toBe('W');
  const docs = evidence.map(({ docId, name }) => ({ docId, path: name, gone: docId === missing }));
  const dealId = 'd_00000000000000000000000000';
  const at = '2026-01-01T00:00:00.000Z';
  const links = linked ? docs.map(({ docId }) => ({
    link: {
      id: familyLinkId(dealId, docId), docId, dealId, rev: 1, createdAt: at, updatedAt: at,
      mode: 'linked' as const, family: 'agreement', current: docId === 'B',
    },
    inConflict: false,
  })) : [];
  const [family] = families(docs, links, result.families);
  expect(family.latestVersionId).toBe(current);
  expect(family.drafts.map(({ current }) => current)).toEqual(flags);
  expect(result.families[0].order).toEqual(expect.arrayContaining([['A', 'B'], ['A', 'W'], ['B', 'W']]));
});
