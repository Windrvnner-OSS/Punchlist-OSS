// @vitest-environment node
/**
 * The chat's search of documents comes in fixed pages of 8 from the keyword ranking, which the search helper reads as
 * they are: no fast-model pick, and a blackline's clean draft beside it, within the 8 (#1102).
 */
import { withEvidenceDocs } from './evidenceDocsKit';
import { expectOk } from '../expectOk';
import { quotedPage } from './citedReplyKit';
import { describe, it, expect, vi } from 'vitest';
import type { MeaningSearch } from '../../src/backend/meaningSearch';
import { fail, ok, resultValue } from '../../src/domain/result';
import { nodeAi } from '../../src/backend/ai';
import { CitationModel as StandInService } from './citationModel';
import { StoreKeeper } from '../../src/backend/storeKeeper';
import { memRepo, Mem } from '../adapters/memRepo';
import { tooLong } from '../../src/backend/limits';
import { documentDescription } from './documentReplies';
import { markedAgainst, revisions } from './comparisonFixture';
import type { DocRecord } from '../../src/backend/documents';

type Call = { model: string; system?: string; prompt: string };
let t = 0;
const clock = () => new Date(Date.UTC(2026, 10, 26, 9, 0, 0, t++)).toISOString();
const doc = (n: number, name: string): DocRecord =>
  ({ docId: `doc_${String(n).padStart(24, '0')}`, hash: 'h', name, folder: 'vdr', rel: name, size: 1, pages: 4 });
const two = (i: number) => String(i).padStart(2, '0');
/** 30 turbine warranties, a blackline of one of them, and 30 permits that share no word with the query */
function roomWith(revisedNumber: number): DocRecord[] {
  const warranties = Array.from({ length: 30 }, (_v, i) => doc(i + 1, `Turbine warranty ${two(i + 1)}.pdf`));
  const revised = warranties[revisedNumber - 1];
  const comparison = {
    ...doc(31, `Turbine warranty ${two(revisedNumber)} (blackline).pdf`),
    ...documentDescription('Comparison against an unavailable original'),
    ...markedAgainst(revised),
  };
  Object.assign(revised, documentDescription('Clean revised warranty'));
  return [...warranties, comparison, ...Array.from({ length: 30 }, (_v, i) => doc(i + 40, `Permit ${two(i + 1)}.pdf`))];
}
const ROOM = roomWith(5);
const isTurn = (c: Call) => !!c.system?.includes('You work in turns');
const isPick = (c: Call) => c.prompt.includes('Which of them should be read');
const isRead = (c: Call) => c.prompt.startsWith('Documents:\n');
const answer = { text: 'ok', sources: [] };

const setup = (...tools: Record<string, unknown>[]) => setupIn(ROOM, tools);
const NO_HELP = { text: '', sources: [] };

/** `refuseOver`: a read of more documents than this is refused as too long, as a service refuses one */
function setupIn(
  room: DocRecord[],
  tools: Record<string, unknown>[],
  refuseOver = Infinity,
  help: Record<string, unknown> | ((call: Call) => Record<string, unknown>) = NO_HELP,
  meaning?: MeaningSearch,
  other: DocRecord[] = [],
) {
  const turns: Call[] = []; const reads: Call[] = []; const picks: Call[] = [];
  const svc = new StandInService(async (c) => {
    const call = c as Call;
    if (isTurn(call)) { turns.push(call); return JSON.stringify(tools[turns.length - 1] ?? answer); }
    if (isPick(call)) picks.push(call);
    if (isRead(call) && names(call).length > refuseOver) throw tooLong('too long', 400);
    if (isRead(call)) reads.push(call);
    return JSON.stringify(typeof help === 'function' ? help(call) : help);
  });
  (svc as { converse?: unknown }).converse = undefined;
  const keeper = new StoreKeeper(svc, new Mem(), { recheckMs: 0, clock });
  const records = (dealId: string) => dealId === 'd1' ? room : other;
  const docs = withEvidenceDocs({
    attachedRoom: () => 'Attachments',
    records,
    wanted: async (dealId: string, ids: string[]) => records(dealId).filter((r) => ids.includes(r.docId))
      .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) })),
  });
  const ai = nodeAi({ service: svc, keeper, repo: memRepo(clock), clock, docs, width: 8, meaning });
  return { ai, turns, reads, picks };
}
/** the documents a read was given, in the order it lists them */
const names = (c: Call) =>
  [...c.prompt.matchAll(/^(?:\w+\/)?doc_[0-9a-f]{24}: (?:.*\/)?(.+?\.pdf)/gm)].map((m) => m[1]);
const docs = (page?: number) =>
  ({ tool: 'search', what: 'documents', query: 'turbine warranty', ...(page ? { page } : {}) });
const ask = (message: string) => ({ dealId: 'd1', message, history: [], model: 'standard' });
const RANKED = ['01', '02', '03', '04', '05', '05 (blackline)', '06', '07', '08', '09', '10', '11', '12', '13', '14',
  '15',
  ...Array.from({ length: 15 }, (_v, i) => two(i + 16))].map((x) => `Turbine warranty ${x}.pdf`);

describe('searching documents from the chat, a page at a time', () => {
  it('exposes the keyword ranking before chat batching', async () => {
    const s = setup(docs(), docs(2));
    const ranked = resultValue(await s.ai.rankDocuments!('d1', 'turbine warranty')).items;
    expect(ranked.map(({ name }) => name)).toEqual([
      ...RANKED.slice(0, 4), 'Turbine warranty 05 (blackline).pdf', 'Turbine warranty 05.pdf', ...RANKED.slice(6),
    ]);
    expectOk(await s.ai.answer(ask('Hello')));
    expect(s.reads.map(names)).toEqual([RANKED.slice(0, 8), RANKED.slice(8, 16)]);
  });

  it('reads the first and second 8 of the ranking, with no pick, and says how many pages there are', async () => {
    const s = setup(docs(), docs(2));
    expectOk(await s.ai.answer(ask('Hello')));
    const [first, second] = s.reads.slice(-2);
    expect(names(first)).toEqual(RANKED.slice(0, 8));
    expect(names(second)).toEqual(RANKED.slice(8, 16));
    expect(s.picks).toHaveLength(0);
    expect(s.turns[1].prompt).toContain('Page 1 of 4. Ask for page 2 for more.');
  });

  it('puts a blackline\'s clean draft just before it, within the 8', async () => {
    const s = setup(docs());
    expectOk(await s.ai.answer(ask('Hello')));
    const got = names(s.reads[s.reads.length - 1]);
    expect(got).toHaveLength(8);
    expect(got.indexOf('Turbine warranty 05.pdf') + 1).toBe(got.indexOf('Turbine warranty 05 (blackline).pdf'));
  });

  it('never splits a blackline from its clean draft across pages: the pair starts the next page', async () => {
    const s = setupIn(roomWith(8), [docs(), docs(2)]);
    expectOk(await s.ai.answer(ask('Hello')));
    const [first, second] = s.reads.slice(-2).map(names);
    const warranty = (x: string) => `Turbine warranty ${x}.pdf`;
    expect(first).toEqual(['01', '02', '03', '04', '05', '06', '07'].map(warranty));
    expect(second).toEqual(['08', '08 (blackline)', '09', '10', '11', '12', '13', '14'].map(warranty));
    expect(s.turns[1].prompt).toContain('Page 1 of 4. Ask for page 2 for more.');
  });

  it('reads both halves of a page refused as too long', async () => {
    const s = setupIn(ROOM, [docs()], 4);
    expectOk(await s.ai.answer(ask('Hello')));
    expect(s.reads.map(names)).toEqual([RANKED.slice(0, 4), RANKED.slice(4, 8)]);
    expect(s.turns[1].prompt).not.toContain('Not opened');
  });

  it.each([true, false])('fits earlier citations only when the later answer keeps them (%s)', async (keep) => {
    const [first, second] = ROOM;
    const earlier = { text: [[{ sentence: 'The first warranty applies.', cites: [1] }]],
      sources: [quotedPage(first.docId, 1, 'The first warranty applies.')] };
    const later = keep ? earlier : { text: [[{ sentence: 'The second warranty applies.', cites: [1] }]],
      sources: [quotedPage(second.docId, 1, 'The second warranty applies.')] };
    const s = setupIn([first, second], [docs(), later], 1,
      (call) => names(call).includes(first.name) ? earlier : later);
    const result = resultValue(await s.ai.answer(ask('What does the turbine warranty say?')));
    expect(s.reads.map(names)).toEqual([[first.name], [second.name]]);
    const fence = /Earlier answer:\nBEGIN DOCUMENT TEXT ([^\n]+)\n(.*)\nEND DOCUMENT TEXT \1/;
    const fenced = fence.exec(s.reads[1].prompt);
    expect(JSON.parse(fenced?.[2] ?? 'null')).toEqual(earlier);
    const passages = s.turns[1].prompt.split('Passages:')[1];
    expect(passages).toContain(later.sources[0].doc);
    expect(passages).not.toContain(keep ? second.docId : first.docId);
    expect(result.sources.map(({ docId }) => docId)).toEqual([later.sources[0].doc]);
  });

  it('shows a document id once, as the code on its entry, with all its passages inside (#2020)', async () => {
    const [first] = ROOM;
    const reply = { text: [[{ sentence: 'It applies twice.', cites: [1, 2] }]],
      sources: [quotedPage(first.docId, 1, 'It applies.'), quotedPage(first.docId, 2, 'Again.')] };
    const s = setupIn([first], [docs(), reply], 1, () => reply);
    expectOk(await s.ai.answer(ask('What does the turbine warranty say?')));
    const passages = s.turns[1].prompt.split('Passages:\n')[1];
    const entry = new RegExp(`BEGIN DOCUMENT TEXT ${first.docId}\\n([\\s\\S]*?)\\nEND DOCUMENT TEXT ${first.docId}`);
    expect(passages.match(new RegExp(`BEGIN DOCUMENT TEXT ${first.docId}`, 'g'))).toHaveLength(1);
    expect(entry.exec(passages)?.[1]).toMatch(/It applies\.[\s\S]*Again\./);
    expect(passages).not.toMatch(new RegExp(`^${first.docId} `, 'm'));
  });

  it('can be asked for the last page first: it holds the last 7', async () => {
    const s = setup(docs(4));
    expectOk(await s.ai.answer(ask('Hello')));
    expect(names(s.reads[s.reads.length - 1])).toEqual(RANKED.slice(24));
    expect(s.turns[1].prompt).toContain('Page 4 of 4.');
  });

  it('after the model searches everything, page 2 of documents is the second 8', async () => {
    const s = setup({ ...docs(), what: 'all' }, docs(2));
    expectOk(await s.ai.answer(ask('turbine warranty')));
    const footer = 'Page 1 of 4. Ask for page 2 of "documents" for more.';
    expect(s.turns[0].prompt).not.toContain(footer);
    expect(s.turns[1].prompt).toContain(footer);
    expect(s.reads.map(names)).toEqual([RANKED.slice(0, 8), RANKED.slice(8, 16)]);
  });

  it('a page past the last says how many pages there are, and reads nothing', async () => {
    const s = setup(docs(9));
    expectOk(await s.ai.answer(ask('Hello')));
    expect(s.reads).toHaveLength(0);
    expect(s.turns[1].prompt).toContain('Documents: no page 9: there are 4 pages.');
  });
});

describe('what the search helper writes is kept as written', () => {
  it('reaches the next turn with its leading and trailing spacing', async () => {
    const s = setupIn(ROOM, [docs()], Infinity, { text: ' Helper words.\t', sources: [] });
    expectOk(await s.ai.answer(ask('Hello')));
    expect(s.turns[1].prompt).toContain('opened');
    expect(s.turns[1].prompt).toContain(' Helper words.\t');
  });
});


function meaningFake(scores: ReadonlyMap<string, number>, zeroTextId?: string): MeaningSearch {
  return {
    async needs() { return false; },
    async missing() { return []; },
    adopt: async () => [],
    async put() {},
    async cover() {},
    async endPass() {},
    async endIngestion() {},
    async close() {},
    async scoreCandidatePairs() {
      throw new Error('Unexpected meaning pair scoring');
    },
    async rank(_dealId, _query, ids) {
      const ranked = new Map(ids.flatMap((id) => scores.has(id) ? [[id, scores.get(id)!]] : []));
      const indexed = ranked.size + (zeroTextId && ids.includes(zeroTextId) ? 1 : 0);
      const status = { serving: indexed ? 'small' as const : null, indexed,
        total: ids.length, unembedded: ids.length - ranked.size };
      return { result: ok(ranked), status };
    },
  };
}

it('shares meaning order across catalog and chat and reads scored rows before any deal tail', async () => {
  const cosine = [[ROOM[4].docId, -1], [ROOM[5].docId, 0], [ROOM[8].docId, 0]] as const;
  const other = [doc(100, 'Annex 01.pdf'), doc(101, 'Annex 02.pdf')];
  const meaning = meaningFake(new Map(cosine), ROOM[40].docId);
  const s = setupIn(ROOM, [docs(), docs(100)], Infinity, NO_HELP, meaning, other);
  const ranked = resultValue(await s.ai.rankDocuments!('d1', 'turbine warranty'));
  expect(ranked.meaningIndex).toEqual({
    serving: 'small', indexed: 4, total: ROOM.length, unembedded: ROOM.length - 3,
  });
  expect(ranked.items.slice(0, 3).map(({ name }) => name)).toEqual([
    'Turbine warranty 06.pdf', 'Turbine warranty 09.pdf', 'Turbine warranty 05.pdf',
  ]);
  expect(ranked.items.slice(3, 6).map(({ name }) => name)).toEqual([
    'Permit 01.pdf', 'Permit 02.pdf', 'Permit 03.pdf',
  ]);
  const answer = resultValue(await s.ai.answer({ ...ask('Hello'), dealId: undefined, dealIds: ['d2', 'd1'] }));
  // The reader groups the chosen page by deal in its prompt.
  expect(names(s.reads[0]).slice(0, 3)).toEqual(ranked.items.slice(0, 3).map(({ name }) => name));
  expect(names(s.reads[0]).slice(3).sort()).toEqual([
    'Annex 01.pdf', 'Annex 02.pdf', 'Permit 01.pdf', 'Permit 02.pdf', 'Permit 03.pdf',
  ]);
  const unembedded = ROOM.length + other.length - 3;
  const count = `Ranked by meaning: 3 · Unranked: ${unembedded}`;
  expect(answer.research?.steps[0].result).toContain(`${count} · 8 opened · 0 passages`);
  expect(s.reads[0].prompt).toContain(count);
  expect(s.turns[1].prompt).toContain(count);
  expect(s.turns[2].prompt).toContain(count);
  expect(s.turns[2].prompt).toContain('no page 100');
  expect(s.reads).toHaveLength(1);
});

it('reports an all-unembedded room to both models', async () => {
  const s = setupIn(ROOM, [docs()], Infinity, NO_HELP, meaningFake(new Map()));
  const answer = resultValue(await s.ai.answer(ask('Hello')));
  const count = `Ranked by meaning: 0 · Unranked: ${ROOM.length}`;
  expect(s.reads[0].prompt).toContain(count);
  expect(s.turns[1].prompt).toContain('path/id order within each deal');
  expect(answer.research?.steps[0].result).toContain(count);
});

it('reports an empty eligible inventory without reading a page', async () => {
  const s = setupIn([], [docs()], Infinity, NO_HELP, meaningFake(new Map()));
  const answer = resultValue(await s.ai.answer(ask('Hello')));
  expect(s.reads).toHaveLength(0);
  expect(s.turns[1].prompt).toContain('No eligible documents to search');
  expect(s.turns[1].prompt).toContain('Ranked by meaning: 0 · Unranked: 0');
  expect(answer.research?.steps[0].result).toContain('Ranked by meaning: 0 · Unranked: 0');
});

it('reports an exhausted meaning failure without reading keyword matches', async () => {
  const meaning = meaningFake(new Map());
  const meaningIndex = { serving: null, indexed: 0, total: ROOM.length, unembedded: ROOM.length };
  const message = 'Meaning search could not encode the query';
  vi.spyOn(meaning, 'rank').mockResolvedValue({
    result: fail({ kind: 'failed', message }), status: meaningIndex,
  });
  const s = setupIn(ROOM, [docs()], Infinity, NO_HELP, meaning);
  expect(await s.ai.rankDocuments!('d1', 'turbine warranty')).toEqual(
    fail({ kind: 'failed', message, meaningIndex }),
  );
  const answer = resultValue(await s.ai.answer(ask('Hello')));
  expect(s.reads).toHaveLength(0);
  expect(s.turns[1].prompt).toContain(message);
  expect(answer.research?.steps[0].result).toContain(message);
});

it('leaves a blank catalog query empty and refuses a blank chat search before ranking', async () => {
  const meaning = meaningFake(new Map([[ROOM[0].docId, 1]]));
  const rank = vi.spyOn(meaning, 'rank');
  const s = setupIn(ROOM, [{ ...docs(), query: '  ' }], Infinity, NO_HELP, meaning);
  expect(resultValue(await s.ai.rankDocuments!('d1', '  '))).toEqual({
    items: [], meaningIndex: { serving: null, indexed: 0, total: 0, unembedded: 0 },
  });
  expectOk(await s.ai.answer(ask('Hello')));
  expect(s.turns[1].prompt).toContain('search without a query');
  expect(rank).not.toHaveBeenCalled();
});


it('keeps draft families and secondary presentation within the scored segment', async () => {
  const clean = [
    doc(101, 'Credit Agreement (draft 1).pdf'),
    doc(102, 'Credit Agreement (draft 2).pdf'),
    doc(103, 'Credit Agreement (draft 3).pdf'),
  ];
  for (const draft of clean) Object.assign(draft, documentDescription('Credit agreement revision'));
  Object.assign(clean[0], { decision: revisions(...clean.map(({ docId }) => docId)) });
  const blacklines = [
    doc(104, 'Guarantee blackline.pdf'), doc(105, 'Lease blackline.pdf'), doc(106, 'Side letter blackline.pdf'),
  ].map((record) => ({ ...record, ...documentDescription('Marked comparison'), ...markedAgainst() }));
  const ties = [doc(109, 'A side memo.pdf'), doc(108, 'A side memo.pdf')];
  const ordinary = doc(107, 'Credit Summary.pdf');
  const room = [...ROOM, ...clean, ...blacklines, ...ties, ordinary];
  const scores = new Map([
    ...blacklines.map(({ docId }, index) => [docId, 1 - index * 0.1] as const),
    [clean[0].docId, 0.5], [ordinary.docId, 0.4], [clean[2].docId, 0.3],
  ]);
  const meaning = meaningFake(scores);
  const rank = vi.spyOn(meaning, 'rank');
  const s = setupIn(room, [], Infinity, NO_HELP, meaning);
  const result = resultValue(await s.ai.rankDocuments!('d1', 'A side memo'));
  const ids = result.items.map(({ docId }) => docId);
  expect(ids.slice(0, 8)).toEqual([
    blacklines[0].docId, blacklines[1].docId, clean[0].docId, clean[2].docId, ordinary.docId,
    blacklines[2].docId, ties[1].docId, ties[0].docId,
  ]);
  expect(rank.mock.calls[0][2]).toHaveLength(result.items.length);
  expect(ids.indexOf(clean[1].docId)).toBe(8);
});

describe('a turn whose reply cannot be read', () => {
  it.each([['asked afresh', true], ['in a kept conversation', false]])(
    'fails with the reason from the model call, %s',
    async (_where, afresh) => {
      const svc = new StandInService(async (c) => (isTurn(c as Call) ? 'Sorry, I cannot help with that.' : '{}'));
      if (afresh) (svc as { converse?: unknown }).converse = undefined;
      const keeper = new StoreKeeper(svc, new Mem(), { recheckMs: 0, clock });
      const docs = withEvidenceDocs({ attachedRoom: () => 'Attachments', records: () => ROOM, wanted: async () => [] });
      const ai = nodeAi({ service: svc, keeper, repo: memRepo(clock), clock, docs, width: 8 });
      const result = await ai.answer(ask('Hello'));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect((result.error as { cause?: string }).cause).toMatch(/\): The reply could not be read as JSON/);
      }
    });
});

describe('a repair the service refuses in a kept conversation', () => {
  it('gives the service text as the cause', async () => {
    const svc = new StandInService(async (c) => {
      const { prompt } = c as Call;
      if (prompt.includes('Send it again as valid JSON')) throw new Error('HTTP 400: provider rejected the repair');
      return isTurn(c as Call) ? 'Sorry, I cannot help with that.' : '{}';
    });
    const keeper = new StoreKeeper(svc, new Mem(), { recheckMs: 0, clock });
    const docs = withEvidenceDocs({ attachedRoom: () => 'Attachments', records: () => ROOM, wanted: async () => [] });
    const ai = nodeAi({ service: svc, keeper, repo: memRepo(clock), clock, docs, width: 8 });
    const result = await ai.answer(ask('Hello'));
    expect(result.ok).toBe(false);
    if (!result.ok) expect((result.error as { cause?: string }).cause).toContain('HTTP 400: provider rejected');
  });
});
