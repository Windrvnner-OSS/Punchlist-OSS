// @vitest-environment node
/**
 * The chat's search of documents comes in fixed pages of 8 from the keyword ranking, which the search helper reads as
 * they are: no fast-model pick, and a blackline's clean draft beside it, within the 8 (#1102).
 */
import { describe, it, expect } from 'vitest';
import { nodeAi } from '../../src/backend/ai';
import { StandInService } from '../../src/backend/service';
import { fromStoreName, StoreKeeper } from '../../src/backend/storeKeeper';
import { memRepo, Mem } from '../adapters/memRepo';
import { TOO_LONG_ASK, tooLong } from '../../src/backend/limits';
import type { DocRecord } from '../../src/backend/documents';

type Call = { model: string; system?: string; prompt: string; files: { text: string; name: string }[] };
let t = 0;
const clock = () => new Date(Date.UTC(2026, 10, 26, 9, 0, 0, t++)).toISOString();
const doc = (n: number, name: string): DocRecord =>
  ({ docId: `doc_${String(n).padStart(24, '0')}`, hash: 'h', name, folder: 'vdr', rel: name, size: 1, pages: 4 });
const two = (i: number) => String(i).padStart(2, '0');
/** 30 turbine warranties, a blackline of one of them, and 30 permits that share no word with the query */
const roomWith = (blacklined: string): DocRecord[] => [
  ...Array.from({ length: 30 }, (_v, i) => doc(i + 1, `Turbine warranty ${two(i + 1)}.pdf`)),
  doc(31, `Turbine warranty ${blacklined} (blackline).pdf`),
  ...Array.from({ length: 30 }, (_v, i) => doc(i + 40, `Permit ${two(i + 1)}.pdf`)),
];
const ROOM = roomWith('05');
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
  help: Record<string, unknown> = NO_HELP,
  options: {
    unavailable?: DocRecord; native?: boolean; rooms?: Record<string, DocRecord[]>;
    refuseTurn?: (call: Call, turn: number) => boolean;
    describe?: boolean;
  } = {},
) {
  const turns: Call[] = [];
  const reads: Call[] = [];
  const picks: Call[] = [];
  const calls: Call[] = [];
  const described: string[] = [];
  const svc = new StandInService(async (c) => {
    const call = c as Call;
    calls.push(call);
    if (isTurn(call)) {
      turns.push(call);
      if (options.refuseTurn?.(call, turns.length)) throw tooLong('request is too long', 413);
      return JSON.stringify(tools[turns.length - 1] ?? answer);
    }
    if (isPick(call)) picks.push(call);
    if (isRead(call) && names(call).length > refuseOver) throw tooLong('too long', 400);
    if (isRead(call)) reads.push(call);
    return JSON.stringify(help);
  });
  if (!options.native) (svc as { converse?: unknown }).converse = undefined;
  const keeper = new StoreKeeper(svc, new Mem(), { recheckMs: 0, clock });
  const records = (dealId: string) => options.rooms?.[dealId] ?? room;
  const docs = {
    records,
    wanted: async (dealId: string, ids: string[]) => records(dealId)
      .filter((r) => ids.includes(r.docId) && r !== options.unavailable)
      .map((r) => ({ docId: r.docId, name: r.name, read: () => new TextEncoder().encode(r.name) })),
    ...(options.describe ? { describe: (_deal: string, docId: string) => { described.push(docId); } } : {}),
  };
  const ai = nodeAi({ service: svc, keeper, repo: memRepo(clock), clock, docs, width: 8, library: [],
    ...(options.native ? { toolCalls: 'native' } : {}), retry: { sleep: async () => {} } });
  const descriptions = () => calls.filter((call) => call.prompt.startsWith('Describe the document '));
  return { ai, turns, reads, picks, descriptions, described };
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
    const left = RANKED.slice(4, 8).map((name) => `vdr/${name}`).join('; ');
    expect(s.turns[1].prompt).toContain(`with the others): ${left}. Read them by name`);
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

describe('one extra Chat file for a clean draft and blackline (#1213)', () => {
  const ordinary = [
    'Term Sheet.pdf', 'Land Lease.pdf', 'Side Letter.pdf', 'Board Minutes.pdf', 'Power Purchase Agreement.pdf',
    'Environmental Permit.pdf', 'Grid Connection Agreement.pdf', 'Insurance Schedule.pdf', 'Closing Checklist.pdf',
  ].map((name, index) => doc(index + 1, name));
  const clean = doc(10, 'Credit Agreement.pdf');
  const blackline = doc(11, 'Credit Agreement (blackline).pdf');
  const pair = [clean, blackline];
  const attach = (files: DocRecord[]) => files.map(({ name, docId }) => ({ doc: name, docId }));
  const sent = (call: Call) => call.files.map(({ text }) => text);
  const read = (files: DocRecord[]) => ({ tool: 'read', docs: files.map(({ name }) => `vdr/${name}`) });

  it.each([false, true])('uses one nine-file request for the pair (native read: %s)', async (native) => {
    const first = ordinary.slice(0, 7);
    const requested = [...first, blackline];
    const cited = { text: 'The margin changed. [1]', sources: [{ doc: blackline.docId, page: 2 }] };
    const s = setupIn([...first, ...pair], native ? [read(requested), cited] : [cited], Infinity, NO_HELP, { native });
    const question = ask('Summarize.');
    const result = await s.ai.answer(native ? question : { ...question, attachments: attach(requested) });
    expect(s.turns.map(sent)).toEqual([
      ...(native ? [[]] : []), [...first, ...pair].map(({ name }) => name),
    ]);
    expect(result).toMatchObject({ ok: true, value: {
      sources: [{ docId: blackline.docId, loc: 'p. 2' }], research: { read: { docs: 9, of: 9 } },
    } });
    if (native) {
      expect(s.turns[1].prompt).toContain('Attached for reading');
      expect(result).toMatchObject({ value: { thread: { opened: expect.arrayContaining([
        { dealId: 'd1', docId: blackline.docId },
      ]) } } });
    }
  });

  it('uses the extra slot when the clean draft is already in the batch', async () => {
    const room = [...ordinary.slice(0, 7), ...pair];
    const s = setupIn(room, []);
    const result = await s.ai.answer({ ...ask('Summarize.'), attachments: attach(room) });
    expect(sent(s.turns[0])).toEqual(room.map(({ name }) => name));
    expect(result).toMatchObject({ ok: true, value: { research: { read: { docs: 9, of: 9 } } } });
  });

  it('names every deferred ordinary file and counts the eight it sent', async () => {
    const last = doc(12, 'Construction Schedule.pdf');
    const room = [...ordinary, last];
    const s = setupIn(room, []);
    const result = await s.ai.answer({ ...ask('Summarize.'), attachments: attach(room) });
    expect(sent(s.turns[0])).toEqual(room.slice(0, 8).map(({ name }) => name));
    expect(s.turns[0].prompt).toContain(`vdr/${ordinary[8].name}`);
    expect(s.turns[0].prompt).toContain(`vdr/${last.name}`);
    expect(result).toMatchObject({ ok: true, value: { research: { read: { docs: 8, of: 10 } } } });
  });

  it('names every deferred request in an explicit read of twelve files with three blacklines', async () => {
    const lease = [doc(20, 'Site Lease.pdf'), doc(21, 'Site Lease (blackline).pdf')];
    const direct = [doc(22, 'Direct Agreement.pdf'), doc(23, 'Direct Agreement (blackline).pdf')];
    const first = ordinary.slice(0, 5);
    const deferred = [...ordinary.slice(5), direct[1]];
    const requested = [...first, blackline, lease[1], ...deferred];
    const room = [...ordinary, ...pair, ...lease, ...direct];
    const s = setupIn(room, [read(requested)]);
    const result = await s.ai.answer(ask('Summarize.'));
    expect(sent(s.turns[1])).toEqual([...first, ...pair, ...lease].map(({ name }) => name));
    for (const { name } of deferred) expect(s.turns[1].prompt).toContain(`vdr/${name}`);
    expect(result).toMatchObject({ ok: true, value: { research: { read: { docs: 9, of: 15 } } } });
  });

  it('defers a separate pair that would take the batch to ten and opens it on the next read', async () => {
    const first = ordinary.slice(0, 8);
    const s = setupIn([...first, ...pair], [read([blackline])]);
    const result = await s.ai.answer({ ...ask('Summarize.'), attachments: attach([...first, blackline]) });
    expect(s.turns.map(sent)).toEqual([first.map(({ name }) => name), pair.map(({ name }) => name)]);
    expect(s.turns[0].prompt).toContain(`vdr/${blackline.name}`);
    expect(s.turns[0].prompt).not.toContain(`${blackline.docId}:`);
    expect(result).toMatchObject({ ok: true, value: { research: { read: { docs: 10, of: 10 } } } });
  });

  it.each([false, true])('retries the exact file when deals share a path (native: %s)', async (native) => {
    const own = 'me_00112233aabbccdd';
    const selected = ordinary[8];
    const copy = doc(20, selected.name);
    const path = `vdr/${selected.name}`;
    const handle = `retry/${own}/${selected.docId.slice(4)}`;
    const reply = { text: 'The checklist names the missing approval. [1]',
      sources: [{ doc: `${own}/${selected.docId}`, page: 2 }] };
    const s = setupIn(ordinary, [{ tool: 'read', docs: [handle] }, reply], Infinity, NO_HELP,
      { native, rooms: { d1: [copy] } });
    const result = await s.ai.answer({ message: 'Summarize.', history: [], model: 'standard',
      dealIds: ['d1'], files: own, attachments: attach(ordinary) });
    expect(s.turns[0].prompt).toContain(`${path} (read by ${handle})`);
    expect(s.turns[1].files.map(({ name }) => fromStoreName(name)?.docId)).toEqual([selected.docId]);
    expect(result).toMatchObject({ ok: true, value: { sources: [{ dealId: own, docId: selected.docId }] } });
  });

  it.each([false, true])('names the unread pair and makes no summaries from a refused request (native: %s)',
    async (native) => {
      const first = ordinary.slice(0, 7);
      const summary = { summary: 'The agreement sets out the credit terms.', keywords: ['credit'] };
      const s = setupIn([...first, ...pair], [], Infinity, summary, {
        refuseTurn: (call) => call.files.length > 8, describe: true, native,
      });
      const result = await s.ai.answer({ ...ask('Summarize.'), attachments: attach([...first, blackline]) });
      expect(s.turns.map((call) => call.files.length)).toEqual([9]);
      expect(result).toMatchObject({
        ok: false, error: { kind: 'rejected', message: expect.stringContaining('could not be read together') },
      });
      if (!result.ok) {
        expect(result.error.message).toContain(clean.name);
        expect(result.error.message).toContain(blackline.name);
      }
      await s.ai.described('d1');
      expect(s.descriptions()).toHaveLength(0);
      expect(s.described).toHaveLength(0);
    });

  it.each([false, true])('does not call an accepted pair unread after a later turn fails (native: %s)',
    async (native) => {
      const first = ordinary.slice(0, 7);
      const s = setupIn([...first, ...pair], [{ tool: 'brief' }], Infinity, NO_HELP, {
        refuseTurn: (_call, turn) => turn > 1, native,
      });
      const result = await s.ai.answer({ ...ask('Summarize.'), attachments: attach([...first, blackline]) });
      expect(sent(s.turns[0])).toEqual([...first, ...pair].map(({ name }) => name));
      expect(s.turns.length).toBeGreaterThan(1);
      expect(result).toEqual({ ok: false, error: { kind: 'failed', message: TOO_LONG_ASK } });
    });

  it('withholds the extra-slot blackline if its clean draft is unavailable, then retries the pair', async () => {
    const first = ordinary.slice(0, 7);
    const availability: { unavailable?: DocRecord } = { unavailable: clean };
    const s = setupIn([...first, ...pair], [{
      toJSON() {
        delete availability.unavailable;
        return read([blackline]);
      },
    }], Infinity, NO_HELP, availability);
    const result = await s.ai.answer({ ...ask('Summarize.'), attachments: attach([...first, blackline]) });
    expect(s.turns.map(sent)).toEqual([first.map(({ name }) => name), pair.map(({ name }) => name)]);
    expect(s.turns[0].prompt).toContain(`Could not be attached: vdr/${clean.name}; vdr/${blackline.name}.`);
    expect(s.turns[0].prompt).not.toContain(`${blackline.docId}:`);
    expect(result).toMatchObject({ ok: true, value: { research: { read: { docs: 9, of: 9 } } } });
  });

  it.each([
    { native: false, available: false }, { native: false, available: true },
    { native: true, available: false }, { native: true, available: true },
  ])('describes uncached files from an accepted read (native: $native, draft available: $available)',
    async ({ native, available }) => {
      const cached = { ...ordinary[0], summary: 'The term sheet sets out the proposed credit terms.' };
      const first = [cached, ...ordinary.slice(1, 7)];
      const summary = { summary: 'The agreement sets out the credit terms.', keywords: ['credit'] };
      const s = setupIn([...first, ...pair], [], Infinity, summary, {
        describe: true, native, ...(available ? {} : { unavailable: clean }),
      });
      const result = await s.ai.answer({ ...ask('Summarize.'), attachments: attach([...first, blackline]) });
      expect(result.ok).toBe(true);
      await s.ai.described('d1');
      const uncached = [...first.slice(1), ...(available ? pair : [])];
      expect(s.described.sort()).toEqual(uncached.map(({ docId }) => docId).sort());
      expect(s.descriptions().flatMap(sent).sort()).toEqual(uncached.map(({ name }) => name).sort());
    });

  it('keeps an unavailable file out of the count and citation list', async () => {
    const room = ordinary.slice(0, 2);
    const [available, unavailable] = room;
    const reply = { text: 'The permit changed. [1]', sources: [{ doc: unavailable.docId, page: 1 }] };
    const s = setupIn(room, [reply, answer], Infinity, NO_HELP, { unavailable });
    const result = await s.ai.answer({ ...ask('Summarize.'), attachments: attach(room) });
    expect(sent(s.turns[0])).toEqual([available.name]);
    expect(s.turns[0].prompt).toContain(`vdr/${unavailable.name}`);
    expect(s.turns[0].prompt).not.toContain(`${unavailable.docId}:`);
    expect(result).toMatchObject({ ok: true, value: {
      text: answer.text, sources: [], research: { read: { docs: 1, of: 2 } },
    } });
  });
});
