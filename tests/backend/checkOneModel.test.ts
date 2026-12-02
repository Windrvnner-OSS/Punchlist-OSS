// @vitest-environment node
import { expect, it } from 'vitest';
import { dealList } from './dealList';
import { paths } from './fixtures/relecloudRoom';
import { type Call, deal, doc, itemsIn, nth, OK, setup, val } from './reviewKit';

const agreement = doc(1, 'Credit Agreement.pdf');
const singleItem = [{ id: 'c1', text: 'A credit agreement is in place' }];

function start(
  script: (call: Call, count: number) => unknown, docs = [agreement], items = singleItem, oneModel = true,
) {
  const run = setup(script, { d1: docs }, {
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
