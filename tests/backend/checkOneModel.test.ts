// @vitest-environment node
import { expect, it } from 'vitest';
import { itemId } from '../../src/domain/checklist';
import { dealList } from './dealList';
import { paths } from './fixtures/relecloudRoom';
import { type Call, checkLines, clock, deal, doc, itemsIn, Mem, nth, OK, setup, val, recordMatches } from './reviewKit';

const agreement = doc(1, 'Credit Agreement.pdf');
const singleItem = [{ id: 'c1', text: 'A credit agreement is in place' }];

function start(
  script: (call: Call, count: number) => unknown, docs = [agreement], items = singleItem, oneModel = true,
  shared?: Mem,
) {
  const run = setup(script, { d1: docs }, {
    shared,
    flags: () => 'finding',
    checklist: () => ({ broad: items, product: [], sector: [] }),
  });
  if (oneModel) {
    run.svc.offered = {
      models: [{ id: 'one', name: 'One' }],
      default: 'one',
      fast: 'one',
      standard: 'one',
      thorough: 'one',
    };
  }
  return run;
}

const reply = (call: Call, row: object) => ({ items: itemsIn(call).map(({ tag }) => ({ id: tag, ...row })) });
const cited = (call: Call) => reply(call, OK(call));

async function firstPass(run: ReturnType<typeof start>) {
  await deal(run.repo, 'd1', 'Test deal');
  val(await run.ai.firstPass('d1'));
  expect(run.calls.length).toBeGreaterThan(0);
  return val(await run.ai.checklist('d1'));
}

it('requires a citation on a first pass even when all tiers use one model', async () => {
  const run = start((call) => reply(call, { result: 'ok' }));
  const rows = await firstPass(run);

  expect(rows[0].result).toBe('unsettled');
  expect(run.calls.every(({ prompt }) => prompt.includes('Add "where"'))).toBe(true);
});

it.each(['absent page', 'unsent document'])('leaves an ok citing an %s unsettled', async (invalid) => {
  const run = start((call) => reply(call, {
    result: 'ok',
    where: [invalid === 'absent page' ? { doc: nth(call, 1), page: 41 } : { doc: doc(2, 'Unsent.pdf').docId, page: 1 }],
  }));
  const rows = await firstPass(run);

  expect(run.calls.every(({ prompt }) => prompt.includes('Add "where"'))).toBe(true);
  expect(rows[0].result).toBe('unsettled');
});

it('asks again for a usable citation and accepts the corrected reply', async () => {
  const run = start((call, count) => count === 1 ? reply(call, { result: 'ok' }) : cited(call));
  const rows = await firstPass(run);

  expect(run.calls.some(({ prompt }) => prompt.includes('As "ok" it needs "where"'))).toBe(true);
  expect(rows[0]).toMatchObject({ result: 'satisfied', sources: [{ docId: agreement.docId, loc: 'p. 1' }] });
});

it('accepts a cited ok on the first pass', async () => {
  const rows = await firstPass(start(cited));

  expect(rows[0]).toMatchObject({ result: 'satisfied', sources: [{ docId: agreement.docId, loc: 'p. 1' }] });
});

it.each([true, false])('keeps 200 cited items satisfied after Check again (one model: %s)', async (oneModel) => {
  const items = dealList().items.slice(0, 200).map((text, index) => ({ id: `c${index + 1}`, text }));
  const room = paths.slice(0, 40).map((path, index) => doc(index + 1, path.split('/').pop()!, { rel: path }));
  const run = start(cited, room, items, oneModel);
  const before = await firstPass(run);
  expect(before.map(({ result }) => result)).toEqual(Array(200).fill('satisfied'));
  const callCount = run.calls.length;

  val(await run.ai.checkAll({ dealId: 'd1' }));

  const calls = run.calls.slice(callCount);
  expect(calls.some(({ prompt }) => !prompt.includes('Add "where"'))).toBe(true);
  expect(calls.some(({ prompt }) => prompt.includes('Add "where"'))).toBe(true);
  const after = val(await run.ai.checklist('d1'));
  expect(after.map(({ result }) => result)).toEqual(Array(200).fill('satisfied'));
});

it.each([true, false])('requires sources after a first-pass rerun (one model: %s)', async (oneModel) => {
  const items = dealList().items.slice(0, 200).map((text, index) => ({ id: `c${index + 1}`, text }));
  const added = items.splice(180);
  const shared = new Mem();
  const run = start(cited, [agreement], items, oneModel, shared);
  const citation = [{ docId: agreement.docId, loc: 'p. 1' }];
  const before = await firstPass(run);
  expect(before).toHaveLength(180);
  for (const row of before) {
    expect(row).toMatchObject({ result: 'satisfied', sources: citation });
  }

  const callCount = run.calls.length;
  const agentCallCount = run.agentCalls.length;
  const lineCount = checkLines(shared).length;
  const addedIds = new Set(added.map(({ id }) => id));
  expect(before.some(({ id }) => addedIds.has(id))).toBe(false);
  items.push(...added);
  run.recs.d1.push(doc(2, 'Term Sheet.pdf'));

  val(await run.ai.firstPass('d1'));

  const quickLooks = run.calls.slice(callCount).filter(({ model, prompt }) => (
    model === (oneModel ? 'one' : 'fast') && !prompt.includes('Add "where"')
  ));
  expect(quickLooks.length).toBeGreaterThan(0);
  const agentItems = run.agentCalls.slice(agentCallCount)
    .filter(({ prompt }) => prompt.includes('This is turn 1 of'))
    .flatMap(({ prompt }) => recordMatches(prompt).map((match) => match[1]));
  expect(agentItems.sort()).toEqual([...addedIds].sort());

  // Check the written passes before a sampled full check can replace their citations.
  const passes = checkLines(shared).slice(lineCount).filter((line) => line.pass && !addedIds.has(line.item));
  expect(passes.map(({ item }) => item).sort()).toEqual(before.map(({ id }) => id).sort());
  for (const pass of passes) {
    expect(pass, pass.item).toMatchObject({ result: 'ok', where: citation });
  }

  const after = val(await run.ai.checklist('d1'));
  expect(after).toHaveLength(200);
  expect(after.filter(({ id }) => addedIds.has(id))).toHaveLength(20);
  for (const row of after) {
    expect(row.result, row.id).toBe('satisfied');
    expect(row.sources?.length ?? 0, row.id).toBeGreaterThan(0);
    if (!addedIds.has(row.id)) expect(row.sources).toMatchObject(citation);
  }
});

it.each([
  ['', 'Tax'],
  ['Insurance', 'Insurance'],
])('writes the checklist finding workstream when the model returns "%s"', async (workstream, expected) => {
  const dealId = 'd_01HZZZZZZZZZZZZZZZZZZZZZZZ';
  const run = setup((call) => reply(call, {
    result: 'finding', title: 'Consent required', workstream, body: ['Lender consent is required. [^1]'],
    sources: [{ doc: nth(call, 1), page: 1 }],
  }), { [dealId]: [agreement] }, { flags: () => 'finding' });
  const [item] = singleItem;
  const id = itemId(dealId, item.text);
  const at = clock();
  val(await run.repo.transaction({
    writes: [{
      kind: 'item', id, expectedRev: null,
      data: { ...item, id, dealId, rev: 0, createdAt: at, updatedAt: at,
        section: 'Financial', subsection: 'Tax' },
    }],
    index: { dealId, add: [{ kind: 'item', id }] },
  }));
  await deal(run.repo, dealId);
  val(await run.ai.firstPass(dealId));
  const [row] = val(await run.ai.checklist(dealId));
  expect(row.result).toBe('finding');
  const stored = val(await run.repo.get('finding', row.findingId!));
  expect(stored?.envelope.data).toMatchObject({ workstream: expected, aiWorkstream: true });
});
