// @vitest-environment node
import { expect, it } from 'vitest';
import { control } from '../../src/control';
import { searchArm } from './searchRelevance/arms';
import { buildEnglishRoom } from './searchRelevance/englishRoom';
import { formatTable, summarize } from './searchRelevance/metrics';
import { buildSearchRoom, type LabelledQuestion, libraryPairCount, RIVAL_PAGES } from './searchRelevance/room';
import { searchWithVariants, standInWriter } from './searchRelevance/variants';

it('summarizes each class using all its questions as the denominator', () => {
  expect(summarize([
    { cls: 'exact', rank: 1 },
    { cls: 'exact', rank: 5 },
    { cls: 'exact', rank: 9 },
    { cls: 'exact', rank: null },
    { cls: 'partial', rank: null },
  ], 5)).toEqual([
    { cls: 'exact', count: 4, rankOne: 0.25, firstPage: 0.5, found: 0.75 },
    { cls: 'partial', count: 1, rankOne: 0, firstPage: 0, found: 0 },
  ]);
});

it('ranks Power Purchase Agreement first for PPA through the built-in expansion', async () => {
  const { rankFor } = searchArm([
    { id: 'agreement', name: 'Power Purchase Agreement.pdf', pages: ['Power Purchase Agreement'] },
    { id: 'approval', name: 'Project Planning Approval.pdf', pages: ['Project Planning Approval'] },
  ]);

  expect(await rankFor('PPA')).toEqual(['agreement']);
});

it.each([
  ['Export License Terms', 'Equipment Lease Transfer'],
  ['Equipment Lease Transfer', 'Export License Terms'],
])('finds literal and described ELT, without inferring initials for %s', async (title, rival) => {
  const { rankFor } = searchArm([
    { id: 'definition', name: `ELT - ${title}.pdf`, pages: ['Introduction'] },
    { id: 'expansion', name: `${title}.pdf`, pages: [title] },
    { id: 'described', name: 'Reference.pdf', pages: ['Introduction'], keywords: ['ELT'] },
    { id: 'rival', name: `${rival}.pdf`, pages: [rival] },
  ]);

  expect(await rankFor('ELT')).toEqual(['definition', 'described']);
});

async function measure(
  questions: LabelledQuestion[],
  docCount: number,
  rankFor: (query: string) => Promise<string[]>,
) {
  const rows = [];
  for (const { text, cls, docId } of questions) {
    const ranked = await rankFor(text);
    const position = ranked.indexOf(docId);
    const rank = position === -1 ? null : position + 1;
    expect(rank === null || (Number.isInteger(rank) && rank > 0 && rank <= docCount)).toBe(true);
    rows.push({ cls, rank });
  }
  return summarize(rows, control.limits.docsPerCall);
}

const CLASS_NOTES = [
  'exact, identifier: the question uses the passage\'s own words.',
  'partial: ties by construction (the passage and each rival page share one of the question\'s three words).',
  'library: an abbreviation the control file expands; the 400 questions reuse a few long forms, which long documents',
  `  can share (${libraryPairCount()} distinct pairs), so long documents can outrank their targets.`,
  'paraphrase: zero by construction (no word shared with the passage); a reference line, not a finding.',
  `Every question has ${RIVAL_PAGES} rival pages elsewhere; room sizes are test parameters.`,
].join('\n');

const standInCases = [
  { hitRate: 1, wrongRate: 0, label: 'Ceiling' },
  { hitRate: 0.5, wrongRate: 0, label: 'Partial coverage' },
  { hitRate: 0.5, wrongRate: 1, label: 'Precision check (every miss writes a wrong variant)' },
];
const relevanceArms = process.env.PUNCHLIST_RELEVANCE_ARMS?.split(',').map((arm) => arm.trim());
const includeArmB = relevanceArms?.includes('b');
const seedTimeout = 240_000;

async function report(seed: number) {
  const { docs, questions } = buildSearchRoom(seed);
  const ranker = searchArm(docs).rankFor;
  const kept = new Map<string, Promise<string[]>>();
  /** one ranking per distinct query text, so the arms that repeat a query do not rank it again */
  const rankFor = (query: string): Promise<string[]> => {
    if (!kept.has(query)) kept.set(query, ranker(query));
    return kept.get(query)!;
  };
  const table = await measure(questions, docs.length, rankFor);
  console.info([
    `Arm A | seed ${seed} | first page: ${control.limits.docsPerCall} documents`,
    "Question text stands in for the model's chosen search terms.",
    CLASS_NOTES,
    formatTable(table),
  ].join('\n'));

  for (const cls of ['exact', 'identifier']) {
    expect(table.find((row) => row.cls === cls)?.firstPage).toBeGreaterThanOrEqual(0.9);
  }
  if (includeArmB) {
    for (const { hitRate, wrongRate, label } of standInCases) {
      const writer = standInWriter(questions, { hitRate, wrongRate, seed });
      const variantTable = await measure(questions, docs.length, searchWithVariants(rankFor, writer));
      console.info([
        `Arm B | seed ${seed} | first page: ${control.limits.docsPerCall} documents`,
        `${label} | stand-in writer | hit rate ${hitRate} | wrong rate on a miss ${wrongRate}`,
        formatTable(variantTable),
      ].join('\n'));
    }
  }
}

/** The report runs seed 1 by default; PUNCHLIST_RELEVANCE_SEEDS="1,2,3" runs more (about 90 seconds a seed). */
const seeds = (process.env.PUNCHLIST_RELEVANCE_SEEDS ?? '1').split(',').map(Number);
if (!seeds.every(Number.isInteger)) throw new Error('PUNCHLIST_RELEVANCE_SEEDS must list whole numbers, like 1,2,3');

it.each(seeds)('reports current search relevance for seed %i', async (seed) => {
  await report(seed);
}, seedTimeout * (includeArmB ? 1 + 2 * standInCases.length : 1));

if (relevanceArms?.includes('english')) {
  it.each(seeds)('reports real English search relevance for seed %i', async (seed) => {
    const { docs, questions } = buildEnglishRoom(seed);
    const table = await measure(questions, docs.length, searchArm(docs).rankFor);
    console.info([
      `Real English room | Arm A: today's keyword search | seed ${seed}`,
      `First page: ${control.limits.docsPerCall} documents`,
      formatTable(table),
    ].join('\n'));
  }, seedTimeout);
}
