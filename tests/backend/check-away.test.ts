// @vitest-environment node
// A check while some of the deal's documents cannot be reached: an item is never settled on the part of its
// documents that could be read, and the check is not a complete one. At deal scale: 2,000 items, 120 documents.
import { beforeAll, describe, it, expect } from 'vitest';
import { heldChecklistSources } from '../../src/backend/evidenceAvailability';
import { prepareSources } from '../../src/backend/presentSources';
import { setup, doc, val, deal, finding, itemsIn, Mem, OK, seedCheckBaseline } from './reviewKit';

const N_ITEMS = 2000, N_DOCS = 120;
const DOCS = Array.from({ length: N_DOCS }, (_, i) => doc(i + 1, `Agreement ${i + 1}.pdf`, { words: ['agreement', 'signed', 'dated'] }));
/** every third document sits in a part of the data room that can drop */
const OUT = new Set(DOCS.filter((_, i) => i % 3 === 0).map((r) => r.docId));
const list = (n = N_ITEMS) => () => ({ broad: Array.from({ length: n }, (_, i) => ({ id: `c${i + 1}`, text: `Agreement ${i + 1} is signed and dated` })), product: [], sector: [] });
const AWAY = 'The documents chosen for it could not be opened on this PC';
const GROUP_AWAY = 'The documents chosen for this group could not be opened on this PC';
/** the reason, naming the files out of reach: one of those in OUT, at least */
const named = (why: string | undefined) => {
  const reason = [AWAY, GROUP_AWAY].find((prefix) => why?.startsWith(`${prefix}: Agreement `));
  if (!reason || !why) return false;
  const names = why.slice(reason.length + 2);
  return /^Agreement \d+\.pdf(, Agreement \d+\.pdf)*( and (Agreement \d+\.pdf|\d+ more))?\.$/.test(names);
};
const rows = async (s: ReturnType<typeof setup>) => val(await s.ai.checklist('d1'));
const tally = async (s: ReturnType<typeof setup>) => (await rows(s)).reduce((a: Record<string, number>, r) => { a[r.result] = (a[r.result] ?? 0) + 1; return a; }, {});

/**
 * A deal, checked once with everything there. Then `state.away` makes the documents in OUT impossible to send and has the
 * document service say they are out of reach; `state.gone` makes them impossible to send with nothing said (this PC saw
 * them leave its copy). `state.onWanted` is called each time documents are asked for, before they are looked for.
 */
function checkedRoom(shared: Mem, items: number) {
  const state = { away: false, gone: false, all: false, onWanted: () => {} };
  const out = (id: string) => state.all || OUT.has(id);
  const s = setup((c) => {
    const answer = OK(c);
    return { items: itemsIn(c).map(({ tag }) => ({ id: tag, ...answer })) };
  }, { d1: DOCS }, {
    shared, installId: 'pc', checklist: list(items),
    wanted: async (_dealId, ids) => {
      state.onWanted();
      const want = new Set(ids);
      return DOCS.filter((record) => want.has(record.docId) && !((state.away || state.gone) && out(record.docId)))
        .map(({ docId, name }) => ({ docId, name, read: () => new TextEncoder().encode(name) }));
    },
    away: (_dealId, ids) => (state.away ? ids : []),
    goneRecords: () => state.gone ? DOCS.filter((record) => out(record.docId)) : [],
  });
  return { s, state };
}

let baseline: Mem;

/** Each outage case opens its own copy of the same real, completed first-pass journal. */
async function kit(items = N_ITEMS) {
  const result = checkedRoom(items === N_ITEMS ? baseline.copy() : new Mem(), items);
  const { s } = result;
  await deal(s.repo);
  expect(await tally(s)).toEqual(items ? { satisfied: items } : {});
  return result;
}

// #464: The index contains every source, but selected ones are unreachable at dispatch.
async function dropOnSend(awayCount: number, itemCount = N_ITEMS) {
  const checklist = list(itemCount);
  const shared = new Mem();
  const items = checklist().broad;
  const sources = new Map(items.map((item, index) => [item.id, DOCS[index % N_DOCS]]));
  seedCheckBaseline(shared, items, (item) => [sources.get(item.id)!]);
  const selected = DOCS.filter((_, index) => (index + 1) % 6 !== 0).slice(0, awayCount);
  const awayIds = new Set(selected.map((record) => record.docId));
  const dropped = new Set<string>();
  const plannedUploads: string[] = [];
  const answer = (call: Parameters<typeof OK>[0]) => ({
    items: itemsIn(call).map((item) => ({ id: item.tag, ...OK(call) })),
  });
  const s = setup(answer, { d1: DOCS }, {
    shared, installId: 'pc', checklist,
    wanted: async (_dealId, ids, mode) => {
      if (mode === 'plan') plannedUploads.push(...ids);
      const available = DOCS.filter((record) => {
        if (!ids.includes(record.docId)) return false;
        if (!awayIds.has(record.docId)) return true;
        if (mode === 'model') {
          dropped.add(record.docId);
          return false;
        }
        return true;
      });
      return available.map((record) => ({
        docId: record.docId, name: record.name, read: () => new TextEncoder().encode(record.name),
      }));
    },
    away: (_dealId, ids) => ids.filter((id) => dropped.has(id)),
  });
  await deal(s.repo);
  return { s, dropped, sources, plannedUploads };
}

describe('a check while part of the data room cannot be reached', () => {
  beforeAll(async () => {
    baseline = new Mem();
    const { s } = checkedRoom(baseline, N_ITEMS);
    await deal(s.repo);
    val(await s.ai.firstPass('d1'));
    expect(await tally(s)).toEqual({ satisfied: N_ITEMS });
  });

  describe('an item with a chosen document out of reach is left open until it can be read',
    { concurrent: false, shuffle: false }, () => {
    let room: Awaited<ReturnType<typeof kit>>;
    let left: number;

    it('does not settle items based on the documents that remain', async () => {
      room = await kit();
      const { s, state } = room;
      state.away = true;
      const part = val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
      left = part.unchecked!.items;
      expect(part.at).toBeNull();
      expect(left).toBe(5);
      const open = (await rows(s)).filter((row) => row.result === 'unsettled');
      expect(open).toHaveLength(left);
      expect(open.every((row) => named(row.why))).toBe(true);
      expect(val(await s.ai.checked('d1')).left).toMatchObject({ items: left });
    });

    it('checks just the remaining items when the missing documents return', async () => {
      const { s, state } = room;
      state.away = false;
      const rest = val(await s.ai.checkAll({ dealId: 'd1', only: 'left' }));
      expect(rest.itemsInRound).toBe(left);
      expect(rest.at).not.toBeNull();
      expect(rest.unchecked).toEqual({ items: 0, findings: 0 });
      expect(await tally(s)).toEqual({ satisfied: N_ITEMS });
    });
  });

  it('records the result when some selected documents drop out at dispatch', async () => {
    const { s, state } = await kit(); const n = s.calls.length;
    // Selection uses the index. The first dispatch discovers that those in OUT are out of reach.
    let asked = 0;
    state.onWanted = () => {
      if (++asked === 1) state.away = true;
    };
    const part = val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(asked).toBeGreaterThan(1);
    // no call was made on a part of what was chosen: Check again starts each item from the documents it was settled on,
    // so a handful whose documents are all still there is read, and none that had one out of reach is
    const outNames = new Set(DOCS.filter((r) => OUT.has(r.docId)).map((r) => r.name));
    expect(s.calls.slice(n).every((c) => !(c.files ?? []).some((f: { name: string }) => outNames.has(f.name.split('__').pop()!)))).toBe(true);
    expect(part.at).toBeNull();
    expect(part.unchecked!.items).toBe(5);
    expect((await rows(s)).filter((r) => r.result === 'unsettled').every((r) => named(r.why))).toBe(true);
  });

  it('checks surviving explicit evidence and leaves items with no surviving sources unsettled', async () => {
    const { s, state } = await kit();
    state.gone = true;
    const r = val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
    const checked = await rows(s);
    const held = checked.filter(({ result }) => result === 'unsettled');
    expect(r.unchecked?.items).toBe(held.length);
    expect(held.length).toBeGreaterThan(0);
    expect(held.every(({ why }) => why?.includes('left the deal'))).toBe(true);
    expect(checked.some(({ result }) => result === 'satisfied')).toBe(true);
  });

  it('when every document chosen drops out of reach before it is sent, the items say so, and the model is asked nothing', async () => {
    const { s, state } = await kit(); const n = s.calls.length;
    state.all = true;
    state.onWanted = () => { state.away = true; };
    const part = val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(s.calls.length).toBe(n); expect(part.at).toBeNull(); expect(part.unchecked!.items).toBe(N_ITEMS);
    expect((await rows(s)).every(({ result, why }) =>
      result === 'unsettled' && !!why && why.split(/(?<=\.pdf\.)\s+/).filter(Boolean).every(named))).toBe(true);
  });

  it('a finding is not reassessed, nor judged by a check, on part of its documents while the rest are out of reach', async () => {
    const { s, state } = await kit(0);
    // its sources: one document that can drop and one that cannot
    await finding(s.repo, 'f_1', 'Agreement 1 is not signed', { sources: [{ doc: DOCS[0].name, loc: 'p. 1', docId: DOCS[0].docId }, { doc: DOCS[1].name, loc: 'p. 1', docId: DOCS[1].docId }] });
    state.away = true; const n = s.all.length;
    const r = await s.ai.reassess({ dealId: 'd1', findingId: 'f_1' });
    expect(r).toMatchObject({ ok: false, error: { cause: expect.stringContaining(DOCS[0].name) } });
    // dropping between the choice and the sending
    state.away = false; let asked = 0; state.onWanted = () => { if (++asked === 2) state.away = true; };
    const c = val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(c.at).toBeNull(); expect(c.unchecked).toMatchObject({ findings: 1 });
    expect(s.all.slice(n).filter((x) => /does it still stand as written\?|Reassess this finding/.test(x.prompt))).toEqual([]);
  });

  it('a group held back names only the files that could not be sent, on the items that need them', async () => {
    const { s, sources } = await dropOnSend(1, 2);
    const part = val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(part.at).toBeNull();
    expect(part.unchecked).toEqual({ items: 1, findings: 0 });
    const [affected, unaffected] = await rows(s);
    expect(affected).toMatchObject({ result: 'unsettled', why: `${AWAY}: ${sources.get('c1')!.name}.` });
    expect(unaffected.result).toBe('satisfied');
    expect(s.all).toHaveLength(1);
  });

  it('keeps each unaffected item’s selected source when a peer is unavailable', async () => {
    const { s, plannedUploads } = await dropOnSend(1, 3);
    val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(plannedUploads).toEqual([]);
    expect(s.calls.map((call) => ({
      items: itemsIn(call).map(({ tag }) => tag),
      files: call.files?.map(({ name }) => name.split('__').pop()),
    }))).toEqual([
      { items: ['c2', 'c3'], files: ['Agreement 2.pdf', 'Agreement 3.pdf'] },
    ]);
  });

  it('a first pass never restores a citation to a source missing at dispatch', async () => {
    const { s, sources } = await dropOnSend(1, 2);
    val(await s.ai.firstPass('d1'));
    const fast = s.calls.filter((call) => call.model === 'fast');
    expect(fast.flatMap(itemsIn).map(({ tag }) => tag)).toEqual(['c2']);
    const [affected, unaffected] = await rows(s);
    expect(affected.sources?.map(({ docId }) => docId)).not.toContain(sources.get('c1')!.docId);
    expect(unaffected.result).toBe('satisfied');
  });

  it('a quick check does not count the unavailable source against the item it checked separately', async () => {
    const { s, sources } = await dropOnSend(1, 2);
    const part = val(await s.ai.checkAll({ dealId: 'd1' }));
    expect(part.unchecked).toEqual({ items: 1, findings: 0 });
    const [affected, unaffected] = await rows(s);
    expect(affected).toMatchObject({ result: 'unsettled', why: `${AWAY}: ${sources.get('c1')!.name}.` });
    expect(unaffected).toMatchObject({ result: 'satisfied' });
  });


  // #464: Pin the cost of keeping isolated retries separate when documents go away.
  it.each([
    { awayCount: 1, before: 299, extra: 1 },
    { awayCount: 100, before: 251, extra: 16 },
  ])(
    'counts extra model calls at 2,000 items with $awayCount away documents',
    async ({ awayCount, before, extra }) => {
      const { s, dropped, sources } = await dropOnSend(awayCount);
      const result = val(await s.ai.checkAll({ dealId: 'd1', deep: true }));
      expect(result.itemsInRound).toBe(N_ITEMS);
      expect(result.at).toBeNull();
      expect(dropped.size).toBe(awayCount);
      for (const row of await rows(s)) {
        const source = sources.get(row.id)!;
        if (dropped.has(source.docId)) {
          expect(row).toMatchObject({ result: 'unsettled', why: `${AWAY}: ${source.name}.` });
        } else {
          expect(row.result).toBe('satisfied');
        }
      }
      expect(s.all.length - before).toBe(extra);
    },
  );
});

it('holds the group when a missing document cannot be scoped to one item', () => {
  const items = list(2)().broad;
  const [missing, present] = DOCS.map((rec) => ({ dealId: 'd1', rec }));
  const replies = heldChecklistSources(items, [missing, present], [present], prepareSources([]), true);
  const why = "Agreement 1.pdf left this PC's copy or is not available here.";
  expect([...replies ?? []]).toEqual([
    ['c1', { kind: 'weak', away: true, why, reason: why }],
    ['c2', { kind: 'weak', away: true, why, reason: why }],
  ]);
});
