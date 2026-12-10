import { replaceCheckFixtures } from './checkFixtures';
// Shared deal-scale fixtures for arrival screening and evidence reads.
import { affectsShown, deal, doc, finding, itemsIn, Mem, OK, sentNames, setup, val, type Call } from './reviewKit';

export const base = doc(1, 'Credit Agreement.pdf');
export const assets = ['North Ridge Wind', 'Pine Creek Solar', 'Cedar Lake Storage', 'Copper Valley Wind'];
const records = [
  ['Grid connection amendment', 'The grid operator revised the connection milestones.'],
  ['Offtake termination notice', 'The buyer gave notice that the power purchase agreement will end.'],
  ['Construction progress report', 'The contractor reported delays to commissioning and energization.'],
  ['Insurance renewal certificate', 'The policy schedule confirms the renewed coverage and deductible.'],
];
const clauses = [
  'The borrower has delivered evidence of the required debt service reserve.',
  'The grid connection agreement sets a firm deadline for commercial operation.',
  'The construction contract includes liquidated damages for missed milestones.',
  'The offtake agreement permits assignment to the security trustee.',
];
export const risks = [
  'The grid operator can move the scheduled energization date.',
  'The power buyer can terminate before commercial operation.',
  'The construction guarantee expires before final acceptance.',
  'The insurance deductible exceeds the permitted amount.',
];
export const assetAt = (index: number) => assets[index % assets.length];
export const arrivals = Array.from({ length: 1_000 }, (_, index) => {
  const [title, summary] = records[Math.floor(index / assets.length) % records.length];
  const date = new Date(Date.UTC(2026, 0, 1 + Math.floor(index / (assets.length * records.length))));
  return doc(1000 + index, `${assetAt(index)} - ${title} - ${date.toISOString().slice(0, 10)}.pdf`, { summary });
});
export const items = Array.from({ length: 2_000 }, (_, index) => ({
  id: `i_${String(index).padStart(24, '0')}`,
  text: `${assetAt(index)} expansion, parcel ${Math.floor(index / (assets.length * clauses.length)) + 1}: `
    + clauses[Math.floor(index / assets.length) % clauses.length],
}));
export const findings = Array.from({ length: 105 }, (_, index) => `f_${String(index).padStart(24, '0')}`);

export const baseline = [
  base,
  ...Array.from({ length: 8 }, (_, index) => doc(2 + index, `Reserve Schedule ${index}.pdf`)),
];
export const namedForFinding = arrivals.slice(97, 127);
export const namedForItem = arrivals.slice(197, 209);
export const gapArrival = arrivals[300];
const missingArrival = arrivals[400];
export const keywords = Array.from({ length: 30 }, (_, index) => `keyword-${index}`);
export const keywordArrival = { ...arrivals[999], summary: undefined, words: keywords };
export const targetArrivals = new Map([
  [findings[0], namedForFinding],
  [items[0].id, namedForItem],
  [items[1].id, [gapArrival]],
  [items[2].id, [missingArrival]],
]);

function nameArrivals(call: Call) {
  const { findings, items } = affectsShown({ prompt: call.shared ?? call.prompt });
  const shown = new Set(affectsShown(call).docs);
  const pairs = [...findings, ...items].flatMap((id) => (targetArrivals.get(id) ?? [])
    .filter((record) => shown.has(record.docId)).map((record) => `${id} ${record.docId}`));
  return { affected: pairs.length ? [...pairs, pairs[0]] : [] };
}

export const allNames = (calls: Call[]) => [...new Set(calls.flatMap(sentNames))].sort();
export const namesOf = (records: typeof arrivals) => records.map((record) => record.name).sort();

export function evidenceCheck(call: Call) {
  const contradiction = namedForItem.at(-1)!;
  const changed = sentNames(call).includes(contradiction.name);
  return { items: itemsIn(call).map(({ tag }) => {
    const result = tag === items[0].id && changed ? {
      result: 'finding', title: 'Reserve requirement breached', body: ['The reserve falls short. [^1]'],
      sources: [{ doc: contradiction.docId, page: 1, quote: 'As the item requires.' }],
    } : OK(call);
    return { id: tag, ...result };
  }) };
}

export async function evidence() {
  const shared = new Mem();
  const recs = { d1: [...baseline] };
  const open = (repo?: ReturnType<typeof setup>['repo']) => setup(evidenceCheck, recs, {
    repo,
    shared, installId: 'pc', checklist: () => ({ broad: items, product: [], sector: [] }),
    flags: (item) => item.id === items[1].id ? 'gap' : undefined,
    affects: nameArrivals,
    verify: (call) => ({ stands: !sentNames(call).includes(namedForFinding.at(-1)!.name) }),
    wanted: async (_dealId, ids) => recs.d1.filter((record) =>
      ids.includes(record.docId) && record.docId !== missingArrival.docId)
      .map((record) => ({ docId: record.docId, name: record.name, read: () => Buffer.from(record.name) })),
    away: (_dealId, ids) => ids.filter((id) => id === missingArrival.docId),
  });
  let s = open();
  s.svc.inputLimit = () => 200_000;
  s.svc.outputLimit = () => 48_000;
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  await s.ai.close();
  replaceCheckFixtures(shared, (row) => {
    if (row.item === items[0].id && row.result === 'ok') {
      row.where = baseline.map((record) => ({ docId: record.docId, loc: 'p. 1' }));
    }
  });
  s = open(s.repo);
  s.svc.inputLimit = () => 200_000;
  s.svc.outputLimit = () => 48_000;
  for (const [index, id] of findings.entries()) {
    const risk = risks[Math.floor(index / assets.length) % risks.length];
    await finding(s.repo, id, `${assetAt(index)}: ${risk}`, {
      sources: [{ doc: base.name, loc: 'p. 1', docId: base.docId }],
    });
  }
  s.calls.length = 0;
  recs.d1.push(...arrivals.slice(0, -1), keywordArrival);
  const pass = val(await s.ai.firstPass('d1'));
  return { ...s, shared, pass };
}
