// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { steppedRun } from '../fixtures/steppedRun';
import {
  deal, itemsIn, runState, setup, val, type Call,
  recordMatches
} from './reviewKit';
import { exact, invented, source, good, bad, room, firstSentence, CREDIT } from './quoteSendBackKit';
import { pageText } from './quoteSendBackKit';

const findingWritesPerGroup = 250;

/** Pause at counted finding writes while one real check owns the entire worklist. */
function gateFindingWrites(repo: ReturnType<typeof setup>['repo'], pause: () => Promise<void>) {
  const transaction = repo.transaction.bind(repo);
  let writes = 0;
  let boundary: Promise<void> | undefined;
  repo.transaction = async (change) => {
    if (change.writes.some(({ kind }) => kind === 'finding')) {
      if (writes++ % findingWritesPerGroup === 0) boundary = pause();
      await boundary;
    }
    return transaction(change);
  };
  return () => writes;
}

async function checkCorrectionsAtScale(pause: () => Promise<void>) {
  const checklist = () => ({
    broad: Array.from({ length: 2_000 }, (_, index) => ({
      id: `c${index}`, text: `Credit covenant for facility ${index}`,
    })),
    product: [],
    sector: [],
  });
  // runs of the check go together, so each keeps the ids it was asked about
  const idsOf = runState((call: Call) => /This is turn 1 of/.test(call.prompt)
    ? recordMatches(call.prompt).map((match) => match[1]) : undefined);
  const agent = (call: Call) => {
    const ids = idsOf(call)!;
    if (call.prompt.includes('This is turn 1 of')) return { tool: 'read', docs: ['vdr/Credit Agreement.docx'] };
    const quote = call.prompt.includes('Put the whole answer right') ? exact : invented;
    return { items: ids.map((id) => ({ id, result: 'finding', where: [source(quote)] })) };
  };
  const s = setup((call) => ({
    items: itemsIn(call).map(({ tag, text }) => {
      const corrected = call.prompt.includes('This is a second look');
      return Number(text.match(/\d+$/)?.[0]) % 2
        ? { id: tag, result: 'ok', where: [source(corrected ? exact : '')] }
        : { id: tag, result: 'finding', title: text, body: [corrected ? good : bad],
          sources: [source(corrected ? exact : invented)] };
    }),
  }), room, { checklist, pageText, agent });
  const findingWrites = gateFindingWrites(s.repo, pause);
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  expect(findingWrites()).toBe(1_000);
  return s;
}

describe('sends back satisfied places and findings at checklist scale', {
  concurrent: false, shuffle: false,
}, () => {
  let run: ReturnType<typeof steppedRun<Awaited<ReturnType<typeof checkCorrectionsAtScale>>>>;
  beforeAll(() => { run = steppedRun(checkCorrectionsAtScale); });
  afterAll(() => run.close());

  const stages = 1_000 / findingWritesPerGroup;
  for (let stage = 1; stage <= stages; stage++) {
    it(`checks finding corrections in group ${stage} of ${stages}`, async () => {
      await run.advance(stage === stages);
    });
  }

  it('checks correction prompts, all 2,000 citations, and the 1,000 satisfied results', async () => {
    const s = await run.result;
    const corrections = s.calls.filter((call) => call.prompt.includes('This is a second look'));
    expect(corrections.some(({ prompt }) => firstSentence.test(prompt))).toBe(true);
    expect(corrections.some(({ prompt }) => /source 1 \(\n[\s\S]*?\n\) [^\n]*quote/i.test(prompt))).toBe(true);
    const agentCorrections = s.agentCalls.filter(({ prompt }) => prompt.includes('Put the whole answer right'));
    expect(agentCorrections.flatMap(({ prompt }) => prompt.match(/c\d+: Source 1/g) ?? [])).toHaveLength(2_000);
    expect(val(await s.ai.checklist('d1')).filter((row) => row.result === 'satisfied')).toHaveLength(1_000);
  });
});

const correctionKinds = ['ok', 'finding'] as const;
type CorrectionKind = typeof correctionKinds[number];

async function movedPlace(count: number, kind: CorrectionKind, pause?: () => Promise<void>) {
  const credit = { ...CREDIT, pages: 2 };
  const broad = Array.from({ length: count }, (_, index) => ({
    id: `c${index + 1}`, text: `Credit covenant for facility ${index + 1}`,
  }));
  const s = setup((call) => ({
    items: itemsIn(call).map(({ tag, text }) => {
      const correcting = call.prompt.includes('This is a second look');
      const moving = text === broad[0].text;
      const places = [{ ...source(moving && !correcting ? invented : exact), page: moving && correcting ? 2 : 1 }];
      return kind === 'ok'
        ? { id: tag, result: 'ok', where: places }
        : { id: tag, result: 'finding', title: text, body: [`${exact} [1]`], sources: places };
    }),
  }), { d1: [credit] }, {
    checklist: () => ({ broad, product: [], sector: [] }),
    flags: () => 'finding',
    pageText: async () => `${exact} As the item requires.`,
  });
  const findingWrites = pause && kind === 'finding' ? gateFindingWrites(s.repo, pause) : undefined;
  if (pause && kind === 'ok') {
    const answer = s.svc.script;
    let runs = 0;
    let boundary: Promise<void> | undefined;
    s.svc.script = async (call) => {
      if (call.system?.includes('You are checking a batch of due-diligence') && /This is turn 1 of/.test(call.prompt)) {
        if (runs++ % 100 === 0 && runs <= 500) boundary = pause();
        await boundary;
      }
      return answer(call);
    };
  }
  await deal(s.repo);
  val(await s.ai.firstPass('d1'));
  if (findingWrites) expect(findingWrites()).toBe(count);
  return { s, itemId: broad[0].id };
}

async function checkMovedPlace(
  count: number, kind: CorrectionKind, { s, itemId }: Awaited<ReturnType<typeof movedPlace>>,
) {
  const rows = kind === 'ok' ? val(await s.ai.checklist('d1'))
    : val(await s.repo.list('finding', 'd1')).map(({ envelope }) =>
      envelope.data as { itemId: string; sources: unknown[] });
  expect(rows).toHaveLength(count);
  const first = rows.find((row) => ('itemId' in row ? row.itemId : row.id) === itemId);
  expect(first?.sources).toMatchObject([{ loc: 'p. 1', quote: invented, quoteUnconfirmed: true }]);
}

it.each(correctionKinds)('keeps a two-item checklist when a %s correction moves a citation', async (kind) => {
  await checkMovedPlace(2, kind, await movedPlace(2, kind));
});

describe.each(correctionKinds)('a %s citation correction at 2,000 items', (kind) => {
  let run: ReturnType<typeof steppedRun<Awaited<ReturnType<typeof movedPlace>>>>;
  beforeAll(() => { run = steppedRun((pause) => movedPlace(2_000, kind, pause)); });
  afterAll(() => run.close());

  const stages = kind === 'finding' ? 2_000 / findingWritesPerGroup : 5;
  for (let stage = 1; stage <= stages; stage++) {
    it(`checks batch group ${stage} of ${stages}`, async () => { await run.advance(stage === stages); });
  }

  it('keeps all 2,000 results and the place of the unconfirmed citation', async () => {
    await checkMovedPlace(2_000, kind, await run.result);
  });
});
