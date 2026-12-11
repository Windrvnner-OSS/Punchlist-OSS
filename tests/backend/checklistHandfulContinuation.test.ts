// @vitest-environment node
import { expect, it } from 'vitest';
import { oversizedNotices } from '../../src/backend/checklistLosses';
import { checklistRun } from '../../src/backend/checklistRunState';
import { tooLong } from '../../src/backend/limits';
import { readOwnGroup, type Seen } from '../../src/backend/ownReads';
import { readHandfuls } from './checklistHandfulKit';
import { FA, TS, items } from './cutOffKit';
import { doc } from './reviewKit';

it.each([
  ['retains the ordered suffix after splitting a checklist part', true],
  ['does not send the planned candidate suffix after a leading pass', false],
  ['retries a cut-off suffix without replaying the completed lead', true, true],
])('%s', async (_name, explicit, cutOnce = false) => {
  const [finished, continuing] = items(2);
  const clean = doc(3, 'Agreement.pdf');
  const pair = doc(4, 'Agreement blackline.pdf');
  const calls: string[][] = [];
  let cut = false;
  const leading: Seen = explicit ? { kind: 'none', need: 'Leading evidence' } : { kind: 'ok', where: [] };
  const seen = await readHandfuls([finished, continuing], [FA, clean, pair], {
    room: { items: Infinity, docs: Infinity, stuck: 0 },
    clean: new Map([[pair.docId, clean]]),
    planned: new Map([[finished.id, new Set([FA.docId])], [continuing.id, new Set([FA.docId, pair.docId])]]),
    explicit,
    model: 'standard',
    check: async (rows, using, earlier?: ReadonlyMap<string, Seen>) => {
      calls.push(using.map(({ name }) => name));
      if (using.length === 3) throw tooLong('input does not fit');
      if (using.includes(pair)) {
        expect(rows).toEqual([continuing]);
        expect(earlier?.get(continuing.id)).toEqual(leading);
        if (cutOnce && !cut) {
          cut = true;
          return Object.assign(new Map(), { cut: [continuing] });
        }
      }
      const reply: Seen = using[0] === FA ? leading : { kind: 'none', need: 'Suffix' };
      return new Map(rows.map(({ id }) => [id, reply]));
    },
    remember: () => {},
    sizeOf: (rows) => rows.length,
    isolate: async () => new Map(),
    keepRefusal: (error) => { throw error; },
  });
  expect(calls).toEqual([
    [FA.name, clean.name, pair.name], [FA.name],
    ...(explicit ? [[clean.name, pair.name]] : []),
    ...(cutOnce ? [[clean.name, pair.name]] : []),
  ]);
  expect(seen.get(continuing.id)).toEqual(explicit ? { kind: 'none', need: 'Suffix' } : leading);
});

it('does not replay an unread suffix already attempted by the checklist queue', async () => {
  const [item] = items(1);
  const docs = [FA, TS];
  const readFor = new Map<string, Set<string>>();
  const calls: string[][] = [];
  await readOwnGroup({ items: [item], docs }, new Map([[item.id, docs]]), readFor, async (_rows, using) => {
    calls.push(using.map(({ docId }) => docId));
    readFor.set(item.id, new Set([FA.docId]));
    return new Map([[item.id, { kind: 'none', need: 'More evidence' }]]);
  });
  expect(calls).toEqual([[FA.docId, TS.docId]]);
});

it.each([
  ['continues a viable suffix after a terminal oversized comparison', false],
  ['continues both origins on usable units after an attributed oversized pair', true],
])('%s', async (_name, mixed) => {
  const [finished, continuing, candidate] = items(3);
  const suffix = mixed ? [continuing, candidate] : [continuing];
  const clean = doc(3, 'Agreement.pdf');
  const pair = doc(4, 'Agreement blackline.pdf');
  const original = Object.assign(tooLong('provider input limit'), { provider: 'claude', model: 'standard' });
  const calls: string[][] = [];
  const failures: unknown[] = [];
  const losses = new Map();
  const seen = await checklistRun.run({ losses, keep: () => {} }, () =>
    readHandfuls([finished, ...suffix], [FA, clean, pair, TS], {
      dealId: 'd1', losses,
      room: { items: Infinity, docs: Infinity, stuck: 0 },
      clean: new Map([[pair.docId, clean]]),
      planned: new Map([
        [finished.id, new Set([FA.docId])],
        [continuing.id, new Set([FA.docId, pair.docId, TS.docId])],
        [candidate.id, new Set([FA.docId, TS.docId])],
      ]),
      explicit: true,
      model: 'standard',
      check: async (rows, using, earlier) => {
        calls.push(using.map(({ name }) => name));
        if (using.includes(pair)) throw original;
        if (using.includes(TS)) {
          expect(rows).toEqual(suffix);
          for (const { id } of rows) expect(earlier.get(id)).toEqual({ kind: 'none', need: 'Leading evidence' });
        }
        const need = using.includes(TS) ? 'Suffix evidence' : 'Leading evidence';
        return new Map(rows.map(({ id }) => [
          id, id === finished.id ? { kind: 'ok', where: [] } : { kind: 'none', need },
        ]));
      },
      remember: () => {},
      sizeOf: (rows) => rows.length,
      isolate: async () => new Map(),
      keepRefusal: (error) => failures.push(error),
    }));
  expect(calls).toEqual([
    [FA.name, clean.name, pair.name, TS.name], [FA.name, clean.name, pair.name],
    [FA.name], [clean.name, pair.name], [TS.name],
  ]);
  expect(seen.get(finished.id)?.kind).toBe('ok');
  for (const { id } of suffix) expect(seen.get(id)).toEqual({ kind: 'none', need: 'Suffix evidence' });
  expect(oversizedNotices(losses, 'd1', 'unsent-row')).toEqual([]);
  expect(oversizedNotices(losses, 'd1', continuing.id)).toEqual([
    `claude (standard): ${clean.name}, ${pair.name}: too long to send: provider input limit`,
  ]);
  expect(failures).toEqual([expect.objectContaining({
    code: 'doctoolong', message: `${clean.name}, ${pair.name}: too long to send`, cause: original,
  })]);
});

it('continues a row when its unread clean is usable in the next comparison', async () => {
  const [standalone, owner] = items(2);
  const clean = doc(3, 'Agreement.pdf');
  const blackline = doc(4, 'Agreement blackline.pdf');
  const suffixRows: string[] = [];
  await readHandfuls([standalone, owner], [FA, clean, blackline], {
    model: 'standard', explicit: true, room: { items: 2, docs: Infinity, stuck: 0 },
    clean: new Map([[blackline.docId, clean]]),
    planned: new Map([
      [standalone.id, new Set([FA.docId, clean.docId])],
      [owner.id, new Set([FA.docId, clean.docId, blackline.docId])],
    ]),
    sizeOf: (rows) => rows.length,
    isolate: async () => new Map(),
    remember: () => {},
    keepRefusal: () => {},
    check: async (rows, docs) => {
      if (docs.length === 3) throw tooLong('Provider limit');
      if (docs.includes(clean)) suffixRows.push(...rows.map(({ id }) => id));
      return new Map(rows.map(({ id }) => [id, { kind: 'ok', where: [] }]));
    },
  });
  expect(suffixRows).toEqual([standalone.id, owner.id]);
});

it.each([false, true])('sends the recovered clean to every row that chose it (explicit: %s)',
  async (explicit) => {
    const [standalone, owner] = items(2);
    const clean = doc(3, 'Agreement.pdf');
    const blackline = doc(4, 'Agreement blackline.pdf');
    const calls: string[][] = [];
    const losses = new Map();
    const run = () => readHandfuls([standalone, owner], [clean, blackline], {
      dealId: 'd1', model: 'standard', losses, explicit, room: { items: 2, docs: Infinity, stuck: 0 },
      clean: new Map([[blackline.docId, clean]]),
      planned: new Map([[standalone.id, new Set([clean.docId])], [owner.id, new Set([clean.docId, blackline.docId])]]),
      sizeOf: (rows) => rows.length,
      isolate: async () => new Map(),
      remember: () => {},
      keepRefusal: () => {},
      check: async (rows, docs) => {
        calls.push(docs.map(({ name }) => name));
        if (docs.includes(blackline)) throw tooLong('Provider limit');
        expect(rows).toEqual([standalone, owner]);
        return new Map(rows.map(({ id }) => [id, { kind: 'ok', where: [] }]));
      },
    });
    await checklistRun.run({ losses, keep: () => {} }, async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const replies = await run();
        expect(replies.get(standalone.id)?.kind).toBe('ok');
        expect(replies.get(owner.id)?.kind).toBe('ok');
      }
    });
    expect(calls).toEqual([[clean.name, blackline.name], [clean.name], [clean.name]]);
  });
