// @vitest-environment node
import { beforeAll, expect, it } from 'vitest';
import { fencedPattern } from './fence';
import { affectsShown, deal, doc, finding, isAffectsAsk, itemsIn, Mem, OK, setup, val, type Call } from './reviewKit';

const base = doc(1, 'Credit Agreement.pdf');
const assets = ['North Ridge Wind', 'Pine Creek Solar', 'Cedar Lake Storage', 'Copper Valley Wind'];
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
const risks = [
  'The grid operator can move the scheduled energization date.',
  'The power buyer can terminate before commercial operation.',
  'The construction guarantee expires before final acceptance.',
  'The insurance deductible exceeds the permitted amount.',
];
const assetAt = (index: number) => assets[index % assets.length];
const arrivals = Array.from({ length: 1_000 }, (_, index) => {
  const [title, summary] = records[Math.floor(index / assets.length) % records.length];
  const date = new Date(Date.UTC(2026, 0, 1 + Math.floor(index / (assets.length * records.length))));
  return doc(1000 + index, `${assetAt(index)} - ${title} - ${date.toISOString().slice(0, 10)}.pdf`, { summary });
});
const items = Array.from({ length: 2_000 }, (_, index) => ({
  id: `i_${String(index).padStart(24, '0')}`,
  text: `${assetAt(index)} expansion, parcel ${Math.floor(index / (assets.length * clauses.length)) + 1}: `
    + clauses[Math.floor(index / assets.length) % clauses.length],
}));
const findings = Array.from({ length: 100 }, (_, index) => `f_${String(index).padStart(24, '0')}`);

function firstPair(call: Call) {
  const targets = affectsShown({ prompt: call.shared ?? call.prompt });
  const [arrival] = affectsShown(call).docs;
  return `${[...targets.findings, ...targets.items][0]} ${arrival}`;
}

async function run(caches: boolean, count: number, affects = (call: Call, _attempt: number): unknown =>
  ({ affected: [firstPair(call)] })) {
  const result = setup((call) => ({ items: itemsIn(call).map((item) => ({ id: item.tag, ...OK(call) })) }),
    { d1: [base] }, {
      shared: new Mem(), installId: 'pc', checklist: () => ({ broad: items, product: [], sector: [] }),
      affects, verify: () => ({ stands: false }),
    });
  result.svc.cachesPrefix = caches;
  result.svc.inputLimit = () => 200_000;
  result.svc.outputLimit = () => 48_000;
  await deal(result.repo);
  val(await result.ai.firstPass('d1'));
  for (const [index, id] of findings.entries()) {
    await finding(result.repo, id, `${assetAt(index)}: ${risks[Math.floor(index / assets.length) % risks.length]}`);
  }
  result.recs.d1.push(...arrivals.slice(0, count));
  const pass = val(await result.ai.firstPass('d1'));
  const calls = result.svc.calls.filter(isAffectsAsk);
  return { calls, pass, sent: result.ai.usage().find((line) => line.kind === 'affects')?.sent };
}

let cached: Awaited<ReturnType<typeof run>>;
beforeAll(async () => { cached = await run(true, 1_000); }, 60_000);

it('puts 1,000 documents in 20 affects calls', () => {
  expect(cached.calls).toHaveLength(20);
});

it('repeats the same two shared prefixes across the ten questions', () => {
  const prefixes = [...new Set(cached.calls.map((call) => call.shared))];
  expect(prefixes).toHaveLength(2);
  for (const prefix of prefixes) {
    expect(prefix).toBeTruthy();
    expect(cached.calls.filter((call) => call.shared === prefix)).toHaveLength(10);
  }
  const shown = prefixes.map((prefix) => affectsShown({ prompt: prefix ?? '' }));
  expect(shown.flatMap((part) => part.findings).sort()).toEqual([...findings].sort());
  expect(shown.flatMap((part) => part.items).sort()).toEqual(items.map((item) => item.id).sort());
});

it('fences the settled checklist items in each shared prefix', () => {
  const prefixes = new Set(cached.calls.map((call) => call.shared ?? ''));
  for (const prefix of prefixes) {
    const shown = new Set(affectsShown({ prompt: prefix }).items);
    const lines = items.filter((item) => shown.has(item.id)).map((item) => `${item.id}: ${item.text}`);
    const itemBlock = prefix.split('These are the checklist items already settled:\n')[1] ?? '';
    const match = fencedPattern('([\\s\\S]+)').exec(itemBlock);
    expect(match).not.toBeNull();
    expect(match?.[2]).toBe(lines.join('\n'));
  }
});

it('keeps the target lists separate from the 100 arrivals and counts both in usage', async () => {
  for (const call of cached.calls) {
    const shown = affectsShown(call);
    expect(shown.docs).toHaveLength(100);
    expect(shown.findings).toEqual([]);
    expect(shown.items).toEqual([]);
    expect(call.shared).not.toMatch(/^doc_/m);
  }
  const joined = await run(false, 1_000);
  // each run draws its own fence codes (#1709)
  const sameCode = (text: string) => text.replace(/DOCUMENT TEXT [0-9a-f-]{32,36}/g, 'DOCUMENT TEXT code');
  expect(joined.calls.map((call) => sameCode(call.prompt))).toEqual(
    cached.calls.map((call) => sameCode(`${call.shared}\n\n${call.prompt}`)),
  );
  const sent = cached.calls.reduce((sum, call) => sum + call.shared!.length + call.prompt.length, 0);
  expect(cached.sent).toBe(sent);
  expect(joined.sent).toBe(sent + 2 * cached.calls.length);   // the joined text adds a blank line
  expect(cached.pass).toEqual(joined.pass);
  expect(cached.pass.marked).toEqual([findings[0]]);
}, 60_000);

it('keeps the shared prefix intact when retrying an unknown id', async () => {
  const { calls, pass } = await run(true, 1, (call, attempt) =>
    ({ affected: [attempt === 1 ? `unknown ${arrivals[0].docId}` : firstPair(call)] }));
  expect(calls[0].shared).toContain(findings[0]);
  expect(calls[1].shared).toBe(calls[0].shared);
  expect(calls[1].prompt).toContain('unknown');
  expect(pass.marked).toEqual([findings[0]]);
}, 60_000);

it('keeps whole pairs from a cut-off reply and asks for the rest', async () => {
  const entry = (id: string) => JSON.stringify(`${id} ${arrivals[0].docId}`);
  const { calls, pass } = await run(true, 1, (call, attempt) => attempt === 1
    ? `{"affected": [${entry(findings[0])}, ${entry(findings[1])}, "f_`
    : { affected: call.shared?.includes(findings[2]) ? [`${findings[2]} ${arrivals[0].docId}`] : [] });
  expect(calls[0].shared).toContain(findings[0]);
  expect(calls.slice(1).some((call) => call.shared?.includes(findings[2]))).toBe(true);
  expect(pass.marked.sort()).toEqual(findings.slice(0, 3));
}, 60_000);
