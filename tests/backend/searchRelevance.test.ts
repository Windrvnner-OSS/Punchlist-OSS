// @vitest-environment node
import { expect, it } from 'vitest';
import { control } from '../../src/control';
import { searchArm } from './searchRelevance/arms';
import { formatTable, summarize } from './searchRelevance/metrics';
import { buildSearchRoom } from './searchRelevance/room';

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
])('ranks the ELT definition first and also finds %s', async (title, rival) => {
  const { rankFor } = searchArm([
    { id: 'definition', name: `ELT - ${title}.pdf`, pages: ['Introduction'] },
    { id: 'expansion', name: `${title}.pdf`, pages: [title] },
    { id: 'rival', name: `${rival}.pdf`, pages: [rival] },
  ]);

  expect(await rankFor('ELT')).toEqual(['definition', 'expansion']);
});

async function measure(seed: number) {
  const { docs, questions } = buildSearchRoom(seed);
  const { rankFor } = searchArm(docs);
  const rows = [];
  for (const { text, cls, docId } of questions) {
    const ranked = await rankFor(text);
    const position = ranked.indexOf(docId);
    const rank = position === -1 ? null : position + 1;
    expect(rank === null || (Number.isInteger(rank) && rank > 0 && rank <= docs.length)).toBe(true);
    rows.push({ cls, rank });
  }
  return summarize(rows, control.limits.docsPerCall);
}

async function report(seed: number) {
  const table = await measure(seed);
  console.info([
    `Arm A | seed ${seed} | first page: ${control.limits.docsPerCall} documents`,
    "Question text stands in for the model's chosen search terms.",
    formatTable(table),
  ].join('\n'));

  for (const cls of ['exact', 'identifier']) {
    expect(table.find((row) => row.cls === cls)?.firstPage).toBeGreaterThanOrEqual(0.9);
  }
  return table;
}

/** The report runs seed 1 by default; PUNCHLIST_RELEVANCE_SEEDS="1,2,3" runs more (about 90 seconds a seed). */
const seeds = (process.env.PUNCHLIST_RELEVANCE_SEEDS ?? '1').split(',').map(Number);

it.each(seeds)('reports current search relevance for seed %i', async (seed) => {
  await report(seed);
}, 240_000);
