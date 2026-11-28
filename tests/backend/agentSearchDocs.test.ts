// @vitest-environment node
/**
 * The chat's search of documents comes in fixed pages of 8 from the keyword ranking, which the search helper reads as
 * they are: no fast-model pick, and a blackline's clean draft beside it, within the 8 (#1102).
 */
import { describe, it, expect } from 'vitest';
import type { DocRecord } from '../../src/backend/documents';
import { ask, doc, names, retry, setupIn } from './agentDocumentFixture';

const two = (i: number) => String(i).padStart(2, '0');
/** 30 turbine warranties, a blackline of one of them, and 30 permits that share no word with the query */
const roomWith = (blacklined: string): DocRecord[] => [
  ...Array.from({ length: 30 }, (_v, i) => doc(i + 1, `Turbine warranty ${two(i + 1)}.pdf`)),
  doc(31, `Turbine warranty ${blacklined} (blackline).pdf`),
  ...Array.from({ length: 30 }, (_v, i) => doc(i + 40, `Permit ${two(i + 1)}.pdf`)),
];
const ROOM = roomWith('05');
const setup = (...tools: Record<string, unknown>[]) => setupIn(ROOM, tools);
const docs = (page?: number) =>
  ({ tool: 'search', what: 'documents', query: 'turbine warranty', ...(page ? { page } : {}) });
const RANKED = ['01', '02', '03', '04', '05', '05 (blackline)', '06', '07', '08', '09', '10', '11', '12', '13', '14',
  '15',
  ...Array.from({ length: 15 }, (_v, i) => two(i + 16))].map((x) => `Turbine warranty ${x}.pdf`);

describe('searching documents from the chat, a page at a time', () => {
  it('reads the first and second 8 of the ranking, with no pick, and says how many pages there are', async () => {
    const s = setup(docs(), docs(2));
    expect((await s.ai.answer(ask('Hello'))).ok).toBe(true);
    const [first, second] = s.reads.slice(-2);
    expect(names(first)).toEqual(RANKED.slice(0, 8));
    expect(names(second)).toEqual(RANKED.slice(8, 16));
    expect(s.picks).toHaveLength(0);
    expect(s.turns[1].prompt).toContain('Page 1 of 4. Ask for page 2 for more.');
  }, 60_000);

  it('puts a blackline\'s clean draft just before it, within the 8', async () => {
    const s = setup(docs());
    expect((await s.ai.answer(ask('Hello'))).ok).toBe(true);
    const got = names(s.reads[s.reads.length - 1]);
    expect(got).toHaveLength(8);
    expect(got.indexOf('Turbine warranty 05.pdf') + 1).toBe(got.indexOf('Turbine warranty 05 (blackline).pdf'));
  }, 60_000);

  it('never splits a blackline from its clean draft across pages: the pair starts the next page', async () => {
    const s = setupIn(roomWith('08'), [docs(), docs(2)]);
    expect((await s.ai.answer(ask('Hello'))).ok).toBe(true);
    const [first, second] = s.reads.slice(-2).map(names);
    const warranty = (x: string) => `Turbine warranty ${x}.pdf`;
    expect(first).toEqual(['01', '02', '03', '04', '05', '06', '07'].map(warranty));
    expect(second).toEqual(['08', '08 (blackline)', '09', '10', '11', '12', '13', '14'].map(warranty));
    expect(s.turns[1].prompt).toContain('Page 1 of 4. Ask for page 2 for more.');
  }, 60_000);

  it('names the documents of a page the service took as too long to read together, so none is lost', async () => {
    const s = setupIn(ROOM, [docs()], 4);
    expect((await s.ai.answer(ask('Hello'))).ok).toBe(true);
    expect(names(s.reads[s.reads.length - 1])).toEqual(RANKED.slice(0, 4));
    const left = RANKED.slice(4, 8).map((name) => ROOM.find((rec) => rec.name === name)!);
    expect(s.turns[1].prompt).toContain('with the others). Ask to read them by retry handle:');
    for (const doc of left) expect(s.turns[1].prompt).toContain(`- ${retry(doc)} (vdr/${doc.name})`);
  }, 60_000);

  it('can be asked for the last page first: it holds the last 7', async () => {
    const s = setup(docs(4));
    expect((await s.ai.answer(ask('Hello'))).ok).toBe(true);
    expect(names(s.reads[s.reads.length - 1])).toEqual(RANKED.slice(24));
    expect(s.turns[1].prompt).toContain('Page 4 of 4.');
  }, 60_000);

  it('after the first-step search of everything, page 2 is the second 8', async () => {
    const s = setup(docs(2));
    expect((await s.ai.answer(ask('turbine warranty'))).ok).toBe(true);
    expect(names(s.reads[0])).toEqual(RANKED.slice(0, 8));
    expect(s.turns[0].prompt).toContain('Page 1 of 4. Ask for page 2 of "documents" for more.');
    expect(names(s.reads[s.reads.length - 1])).toEqual(RANKED.slice(8, 16));
  }, 60_000);

  it('a page past the last says how many pages there are, and reads nothing', async () => {
    const s = setup(docs(9));
    expect((await s.ai.answer(ask('Hello'))).ok).toBe(true);
    expect(s.turns[1].prompt).toContain('Documents: no page 9: there are 4 pages.');
  }, 60_000);
});

describe('what the search helper writes is kept as written', () => {
  it('reaches the next turn with its leading and trailing spacing', async () => {
    const s = setupIn(ROOM, [docs()], Infinity, { text: ' Helper words.\t', sources: [] });
    expect((await s.ai.answer(ask('Hello'))).ok).toBe(true);
    expect(s.turns[1].prompt).toContain('opened');
    expect(s.turns[1].prompt).toContain(' Helper words.\t');
  }, 60_000);
});
