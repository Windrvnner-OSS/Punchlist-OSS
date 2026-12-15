// @vitest-environment node
import { revisions } from './comparisonFixture';
import { expect, it } from 'vitest';
import { isFirstTurn } from './aiKit';
import { describeFields } from '../../src/backend/workbookDispatch';
import { clock, keepLines, pc, tmp } from './docsKit';
import {
  affectedAs, affectsShown, deal, doc, itemsIn, OK, sentNames, setup, val,
} from './reviewKit';

const version = { page: 1, quote: ' Execution Version ' };
const date = { page: 2, quote: 'Dated as of 4 March 2026' };
const summary = 'Terms of the secured revolving facility.';
const keywords = ['facility'];
const checklist = () => ({
  broad: [{ id: 'b1', text: 'The credit agreement sets out the facility.' }], product: [], sector: [],
});
const settled = (call: Parameters<typeof itemsIn>[0]) => ({
  items: itemsIn(call).map((item) => ({ id: item.tag, ...OK(call) })),
});

function room() {
  const families = Array.from({ length: 120 }, (_, index) => [1, 2].map((draft) => {
    const name = `Credit Agreement ${index} v${draft}.pdf`;
    return doc(2 * index + draft, name, { rel: `Finance/Facility ${index}/${name}` });
  }));
  const unrelated = Array.from({ length: 1_760 }, (_, index) =>
    doc(1_000 + index, `Customer contract territory ${index}.pdf`, { summary: 'Customer contract.' }));
  return { d1: [...families.flat(), ...unrelated] };
}

async function readDescription(reply: object) {
  const recs = room();
  const target = recs.d1[0];
  const fixture = setup(settled, recs, {
    checklist, describes: true, describe: () => ({ summary, keywords, ...reply }),
    agent: (call) => isFirstTurn(call)
      ? { tool: 'read', docs: [`vdr/${target.rel}`] }
      : { items: [{ id: 'b1', result: 'ok', where: [{ doc: target.docId, page: 1 }] }] },
  });
  await deal(fixture.repo);
  const read = async () => {
    val(await fixture.ai.checkAll({ dealId: 'd1', deep: true }));
    await fixture.ai.described('d1');
  };
  await read();
  return { ...fixture, read, target };
}

it('keeps a stated version and date with page and quote from the description reply', async () => {
  const { recs, target, describeCalls } = await readDescription({ version, date });
  expect(recs.d1[0]).toMatchObject({ summary, keywords, stated: { version, date } });
  expect(describeCalls[0].prompt).toContain('"version"');
  expect(describeCalls[0].prompt).toContain('"date"');
  expect(describeCalls[0].prompt).not.toMatch(/defined abbreviations|words people use for the same things/);

  const root = tmp();
  keepLines(root, recs.d1.map((record) => ({
    v: 1, at: clock(), pc: 'office', ...record, summary: undefined, keywords: undefined, stated: undefined,
  })));
  pc(root, 'office').docs.describe('d1', target.docId, { summary, keywords, stated: { version, date } });
  const reopened = pc(root, 'home').docs.records('d1').find((record) => record.docId === target.docId);
  expect(reopened).toMatchObject({ summary, keywords, stated: { version, date } });
});

it('keeps the summary when the reply has no usable version or date', async () => {
  const { recs } = await readDescription({ version: { page: '1', quote: 'Draft 1' }, date: null });
  expect(recs.d1[0]).toMatchObject({ summary, keywords });
  expect(recs.d1[0].stated).toBeUndefined();
});

it('does the same through the batched description path', async () => {
  const recs = room();
  recs.d1 = recs.d1.map((record) => ({ ...record, summary: 'Previously described.' }));
  const fixture = setup(settled, recs, {
    checklist, describes: true,
    affects: (call) => ({
      descriptions: affectsShown(call).docs.map((docId) => ({ docId, summary, keywords, version, date })),
      ...affectedAs(call, 'C1 N1'),
    }),
  });
  await deal(fixture.repo);
  val(await fixture.ai.firstPass('d1'));
  await fixture.ai.settled();
  const arrival = doc(4_000, 'Amendment Notice.pdf');
  recs.d1.push(arrival);
  val(await fixture.ai.firstPass('d1'));
  await fixture.ai.described('d1');
  expect(recs.d1.find((record) => record.docId === arrival.docId)).toMatchObject({ stated: { version, date } });
  expect(fixture.describeCalls).toHaveLength(0);
  const prompt = fixture.affectCalls.find((call) => call.files.length)?.prompt;
  const shape = prompt?.split('Reply as JSON').at(-1);
  expect(shape).toContain('"version"');
  expect(shape).toContain('"date"');
  expect(prompt).not.toMatch(/defined abbreviations|words people use for the same things/);
});

it('makes no extra model call for a document that is read anyway', async () => {
  const { describeCalls, read, target } = await readDescription({ version, date });
  await read();
  expect(describeCalls.map((call) => sentNames(call))).toEqual([[target.name]]);
});

it.each(['Execution Version', 'Final'])(
  'keeps an unnumbered version such as %s as a clue and ranks nothing by it',
  async (quote) => {
    const { recs } = await readDescription({ version: { page: 1, quote } });
    expect(recs.d1[0].stated).toEqual({ version: { page: 1, quote } });
  },
);

it('queues the unread drafts of a listed family', async () => {
  const recs = room();
  const listed = 'vdr/Finance/Facility 0/2026-01-14';
  const paths = ['2026-01-14', '2026-02-14'];
  const name = 'Credit Agreement.pdf';
  for (const [index, folder] of paths.entries()) {
    recs.d1[index] = { ...recs.d1[index], name, rel: `Finance/Facility 0/${folder}/${name}` };
  }
  Object.assign(recs.d1[0], { decision: revisions(recs.d1[0].docId, recs.d1[1].docId) });
  const readFile = `${listed}/${name}`;
  const fixture = setup(settled, recs, {
    checklist, describes: true,
    agent: (call) => {
      if (isFirstTurn(call)) return { tool: 'open_folder', folder: listed };
      if (call.prompt.includes(`Folder "${listed}"`)) return { tool: 'read', docs: [readFile] };
      return { items: [{ id: 'b1', result: 'gap', need: 'An executed facility agreement' }] };
    },
  });
  await deal(fixture.repo);
  val(await fixture.ai.checkAll({ dealId: 'd1', deep: true }));
  await fixture.ai.described('d1');
  expect(recs.d1.slice(0, 2).every((record) => !!record.summary)).toBe(true);
  expect(recs.d1[2].summary).toBeUndefined();
  expect(fixture.describeCalls).toHaveLength(2);
});

it('asks every description path (workbook included) only for keywords, never defined terms or synonyms (#1587)', () => {
  // the workbook, standalone and attached-impact prompts all take their field list from describeFields
  const fields = describeFields();
  expect(fields).toContain('"keywords": the terms someone would search for to find it.');
  expect(fields).not.toMatch(/defined|abbreviation|words people use for the same things/);
});
