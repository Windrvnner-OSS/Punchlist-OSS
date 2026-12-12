// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { evidenceOf } from '../../src/backend/familyEvidence';
import { readFamilyPairs } from '../../src/backend/familySettlement';
import type { MeaningCandidatePair } from '../../src/backend/meaningSearch';

const { packSlices, readFamilySlice } = await import('../../src/backend/familySlices');
type Pair = MeaningCandidatePair;
const terms = ['cedar', 'maple', 'oak', 'pine'];
const ample = 100_000;
const work = { component: ample, deal: ample };

function document(id: string, shut = false, tracked?: number) {
  const name = id + '.pdf';
  return evidenceOf({
    docId: id, name, folder: 'Materials', rel: '2025-01-02/' + name, hash: id, size: 10, words: terms, tracked,
  }, { sight: new Map(), closed: new Set(shut ? [id] : []) }, { order: 'mdy', lastCompactYear: null });
}

function input(groups: string[][], pairs: Pair[], comparisonPairs: Pair[] = [], hidden = '') {
  const ids = new Set(groups.flat().concat(comparisonPairs.flat()));
  return {
    groups, pairs, comparisonPairs,
    evidence: [...ids].map((id) => document(id, id === hidden, id === 'compare' ? 1 : undefined)),
  };
}

it('packs overlapping groups with comparison sides as extra handles and defers components with shut documents', () => {
  const source = input([['a', 'b'], ['b', 'c'], ['d', 'shut']], [['a', 'b'], ['b', 'c'], ['d', 'shut']],
    [['compare', 'b'], ['compare', 'side']], 'shut');
  const [slice, extra] = packSlices(source, ample, ample, work);
  expect(extra).toBeUndefined();
  expect([...slice.primary.values()]).toEqual(['a', 'b', 'c']);
  expect([...slice.handles.values()]).toEqual(['a', 'b', 'c', 'compare', 'side']);
  expect(slice.prompt).toContain('2025-01-02');
  expect(slice.prompt).not.toContain('shut.pdf');
  expect(slice.prompt).not.toContain('d.pdf');
  expect(slice.prompt).not.toContain('"docId"');
});

it.each([
  ['input', 1, ample, work],
  ['output', ample, 1, work],
  ['component work', ample, ample, { component: 1, deal: ample }],
  ['deal work', ample, ample, { component: ample, deal: 1 }],
] as const)('keeps components over the %s limit separate', (kind, inputLimit, outputLimit, workLimit) => {
  const onWorkLimit = vi.fn();
  const source = { ...input([['a', 'b']], [['a', 'b']]), onWorkLimit };
  expect(packSlices(source, inputLimit, outputLimit, workLimit)).toEqual([]);
  if (kind.endsWith('work')) expect(onWorkLimit).toHaveBeenCalledWith(['a', 'b']);
});

it('packs 2,000 documents in bulk with exactly one primary occurrence each', () => {
  const pairs: [string, string][] = Array.from({ length: 1000 }, (_, index) => ['a' + index, 'b' + index]);
  const slices = packSlices(input(pairs, pairs), 16_000, 8_000);
  const ids = slices.flatMap((slice) => [...slice.primary.values()]);
  expect(slices.length).toBeLessThan(100);
  expect(ids).toHaveLength(2000);
  expect(new Set(ids).size).toBe(2000);
});

const payload = (families: string[][] = [], comparisons: unknown[] = []) =>
  JSON.stringify({ decisions: { families, comparisons } });

async function setup(pairs: Pair[] = [['a', 'b']], comparisonPairs: Pair[] = [], groups = [['a', 'b']]) {
  const source = input(groups, pairs, comparisonPairs);
  const [slice] = packSlices(source, ample, ample, work);
  const evidence = source.evidence.filter((doc) => doc !== null);
  const checked = await readFamilyPairs(evidence, [...pairs, ...comparisonPairs], {
    text: async () => ({ text: terms.join(' '), pages: null }),
    markup: async () => null,
  });
  return { slice, checked, scores: new Map<string, number>(), checkComparisons: async (proposals: unknown[]) => {
    if (proposals.length) throw new Error('Unchecked proposal');
    return [];
  }, recordInvented: vi.fn(),
    retry: { retries: 1, waitMs: 0 } };
}

it('accepts a complete named object with empty arrays inside one closed fence', async () => {
  const context = await setup();
  await expect(readFamilySlice(context, async () => ({ text: '```json\n' + payload() + '\n```' })))
    .resolves.toEqual({ families: [], comparisons: [] });
});

it.each([
  ['bare empty array', '[]'],
  ['bare ID arrays', '[["D1","D2"]]'],
  ['missing key', '{"decisions":{"families":[]}}'],
  ['extra key', '{"decisions":{"families":[],"comparisons":[],"extra":[]}}'],
  ['ID arrays outside families', '{"decisions":{"families":[],"comparisons":[["D1","D2"]]}}'],
  ['truncated JSON', '{"decisions":{"families":[]'],
  ['unclosed fence', '```json\n' + payload()],
  ['repaired JSON', '{"decisions":{"families":[],"comparisons":[],}}'],
  ['invalid entry mixed with a valid one', payload([['D1', 'D2'], ['D1']])],
  ['interrupted response', payload()],
])('retries %s and never delivers an outcome', async (kind, text) => {
  const context = await setup();
  const send = vi.fn(async () => ({ text, interrupted: kind === 'interrupted response' }));
  const write = vi.fn();
  await expect(readFamilySlice(context, send).then(write)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(2);
  expect(write).not.toHaveBeenCalled();
});

it('rejects and journals an invented handle', async () => {
  const context = await setup();
  await expect(readFamilySlice(context, async () => ({ text: payload([['D1', 'D999']]) }))).rejects.toThrow();
  expect(context.recordInvented).toHaveBeenCalledWith('D999');
});

it('rejects handles from another slice', async () => {
  const source = input([['a', 'b'], ['c', 'd']], [['a', 'b'], ['c', 'd']]);
  const [slice, second] = packSlices(source, 2200, ample, work);
  expect(second).toBeDefined();
  const other = [...second.primary.keys()][0];
  await expect(readFamilySlice({ ...await setup(), slice }, async () => ({
    text: payload([['D1', other]]),
  }))).rejects.toThrow();
});

it('rejects non-clique chains', async () => {
  const context = await setup([['a', 'b'], ['b', 'c']], [], [['a', 'b', 'c']]);
  await expect(readFamilySlice(context, async () => ({ text: payload([['D1', 'D2', 'D3']]) }))).rejects.toThrow();
});

it('keeps incompatible overlapping checked cliques separate and accepts a single checked clique', async () => {
  const context = await setup([['a', 'b'], ['b', 'c']], [], [['a', 'b'], ['b', 'c']]);
  await expect(readFamilySlice(context, async () => ({ text: payload([['D1', 'D2'], ['D2', 'D3']]) })))
    .resolves.toEqual({ families: [], comparisons: [] });
  await expect(readFamilySlice(context, async () => ({ text: payload([['D1', 'D2']]) })))
    .resolves.toMatchObject({ families: [{ versions: [{ id: 'a' }, { id: 'b' }] }] });
});

it('rejects ordinary comparison membership and accepts only checked comparison scope and sides', async () => {
  const base = await setup([['a', 'b'], ['a', 'compare']], [['compare', 'a']], [['a', 'b', 'compare']]);
  const checked = { candidate: 'compare', scope: 'full', original: null, clean: 'a' } as const;
  const read = base.checked.flat().find(({ doc }) => doc.docId === 'compare')!;
  const attachment = { ...checked, read, signature: '', mayBackLatest: false };
  const context = { ...base, checkComparisons: async (records: unknown[]) => {
    expect(records).toEqual([checked]);
    return [attachment];
  } };
  const proposal = { candidate: 'D3', scope: 'full', original: null, clean: 'D1' };
  await expect(readFamilySlice(context, async () => ({ text: payload([['D1', 'D3']]) }))).rejects.toThrow();
  await expect(readFamilySlice(base, async () => ({ text: payload([], [proposal]) }))).rejects.toThrow();
  await expect(readFamilySlice(context, async () => ({ text: payload([], [{ ...proposal, clean: 'D2' }]) })))
    .rejects.toThrow();
  await expect(readFamilySlice(context, async () => ({ text: payload([], [proposal]) })))
    .resolves.toEqual({ families: [], comparisons: [attachment] });
});

it('retries a provider cutoff and preserves the terminal provider error without delivering an outcome', async () => {
  const context = await setup();
  const error = Object.assign(new Error('provider cutoff text'), {
    code: 'cutoff', provider: 'service', model: 'test',
  });
  const send = vi.fn(async () => { throw error; });
  const write = vi.fn();
  await expect(readFamilySlice(context, send).then(write)).rejects.toMatchObject({
    cause: error, code: 'cutoff', provider: 'service', model: 'test',
  });
  expect(send).toHaveBeenCalledTimes(2);
  expect(write).not.toHaveBeenCalled();
});

it('retains checked version membership in an accepted slice outcome', async () => {
  const context = await setup();
  const outcome = await readFamilySlice(context, async () => ({ text: payload([['D1', 'D2']]) }));
  expect(outcome).toMatchObject({
    families: [{
      versions: [
        { id: 'a', renditions: ['a'], completeness: 'complete' },
        { id: 'b', renditions: ['b'], completeness: 'complete' },
      ],
    }],
  });
});

it('keeps a visible pair in a slice when another member is shut', () => {
  const source = input([['a', 'b', 'shut']], [['a', 'b'], ['b', 'shut']], [], 'shut');
  const [slice] = packSlices(source, ample, ample, work);
  expect(slice?.pairs).toEqual([['a', 'b']]);
  expect([...slice.handles.values()]).toEqual(['a', 'b']);
});
