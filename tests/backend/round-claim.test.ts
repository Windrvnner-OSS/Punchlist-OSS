// @vitest-environment node
import { expectOk } from '../expectOk';
import { expect, expectTypeOf, it, vi } from 'vitest';
import { docsHash, type RLine, type RoundDef, view } from '../../src/backend/rounds';
import { control } from '../../src/control';
import { createGate } from '../../src/backend/modelGate';
import { StandInService } from '../../src/backend/service';
import { currentStopSignal } from '../../src/backend/signInToken';
import { checkLines, deal, doc, itemsIn, Mem, OK, recordsIn, sentNames, setup, val } from './reviewKit';
import { inMemoryWait } from '../deadlines';

const OFFICE = 'office';
const PEER = 'peer';
const SOURCE = 'r_B';
const AT = '2026-11-12T09:00:00.000Z';
const WATCH = 20;
const LAPSE = 1000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((ready) => { resolve = ready; });
  return { promise, resolve };
}

function roundLog(shared: Mem, docList: string[], item: { id: string; text: string }, gone?: { id: string; text: string }) {
  const docs = docsHash(docList);
  const plan = (id: string, by: string): RoundDef => ({
    id, by, kind: 'first', docs, docList,
    sample: { percent: 10, least: 5 }, block: gone ? 2 : 1,
    // `gone` is an item that is no longer on the checklist, so a batch with it has an item to skip
    pieces: [item, ...(gone ? [gone] : [])].map((it) => ({ key: `item:${it.id}`, text: it.text, reason: 'new', stage: 'check' })),
  });
  const log = (): RLine[] => checkLines(shared);
  const say = (pc: string, line: Omit<RLine, 'at'>) => {
    const n = Math.max(0, ...log().map((entry) => entry.n ?? 0)) + 1;
    shared.append(`checks-${pc}-d1.jsonl`, `${JSON.stringify({ v: 1, at: AT, pc, n, ...line })}\n`);
  };
  return { log, plan, say };
}

async function sharedRoom() {
  const shared = new Mem();
  const item = { id: 'margin', text: 'Confirm the credit agreement margin' };
  const agreement = doc(1, 'Credit Agreement.pdf');
  const attachment = doc(2, 'Margin Letter.pdf');
  const documents = [agreement, ...Array.from({ length: 599 }, (_, index) =>
    doc(index + 3, `Operations/Asset ${index + 1}/Maintenance Log.pdf`))];
  const recs = { d1: documents };
  const docList = documents.map(({ docId }) => docId);
  const { log, plan, say } = roundLog(shared, docList, item);
  const started = Date.now();
  const backend = setup((call) => ({ items: itemsIn(call).map(({ tag }) => ({ id: tag, ...OK(call) })) }), recs, {
    shared,
    installId: OFFICE,
    checklist: () => ({ broad: [item], product: [], sector: [] }),
    now: () => Date.parse(AT) + Date.now() - started,
    timing: { watch: WATCH, renew: WATCH, lapse: LAPSE },
  });
  await deal(backend.repo);
  return { ...backend, agreement, attachment, docList, item, log, plan: plan(SOURCE, PEER), say, shared };
}

it('folds, joins and claims the same round with or without an extra core key', async () => {
  expectTypeOf<Extract<keyof RoundDef, 'core'>>().toBeNever();

  for (const extra of ['', ',"core":{"key":"old","ids":["doc_phantom"]}']) {
    const { ai, docList, log, plan, say, shared } = await sharedRoom();
    try {
      const snapshot = [...docList, 'doc_missing_snapshot'];
      const serializedPlan = JSON.stringify({ ...plan, docs: docsHash(snapshot), docList: snapshot });
      const planJson = serializedPlan.slice(0, -1) + extra + '}';
      const line = `{"v":1,"at":"${AT}","pc":"${PEER}","n":1,"plan":${planJson}}`;
      shared.append(`checks-${PEER}-d1.jsonl`, `${line}\n`);
      say(PEER, { member: { round: SOURCE, pc: PEER, epoch: 1, ok: false } });

      const round = view(log()).rounds.get(SOURCE);
      expect(round?.def.docList).toEqual(snapshot);
      expect(round?.pieces).toEqual(plan.pieces);
      val(await ai.firstPass('d1'));
      expect(log().find((line) => line.member?.pc === OFFICE)?.member).toMatchObject({ round: SOURCE, ok: true });
      expect(log().find((line) => line.pc === OFFICE && line.claim)?.claim?.keys)
        .toEqual([`${SOURCE}:block:check:0`]);
      expect(log().find((line) => line.done?.round === SOURCE)?.done?.docs).toEqual(snapshot);
    } finally {
      await ai.close();
    }
  }
});

it('waits for the named attachment before claiming a shared round', async () => {
  const { ai, attachment, log, plan, recs, say } = await sharedRoom();
  plan.pieces[0].also = [attachment.docId];
  plan.docList = [...plan.docList, attachment.docId];
  plan.docs = docsHash(plan.docList);
  say(PEER, { plan });
  say(PEER, { member: { round: SOURCE, pc: PEER, epoch: 1, ok: false } });
  const run = ai.firstPass('d1');
  try {
    await vi.waitFor(
      () => expect(log().find((line) => line.member?.pc === OFFICE)?.member?.ok, 'office waits for attachment')
        .toBe(false),
      inMemoryWait,
    );
    expect(log().some((line) => line.claim?.keys.some((key) => key.startsWith(`${SOURCE}:`)))).toBe(false);
    recs.d1.push(attachment);
    val(await run);
    await vi.waitFor(() => {
      expect(log().some((line) => line.done?.round === SOURCE), 'the shared round finished').toBe(true);
    }, inMemoryWait);
    expect(log().find((line) => line.member?.ok)?.member?.round).toBe(SOURCE);
    expect(log().some((line) => line.pc === OFFICE && line.claim?.keys.some((key) => key.startsWith(`${SOURCE}:`))))
      .toBe(true);
  } finally {
    await ai.close();
    await run;
  }
});

it.each([
  { action: 'reuses the readable selection', keepAgreement: true },
  { action: 'searches when no selection is readable', keepAgreement: false },
])('$action after a peer’s item look cites a document missing locally', async ({ keepAgreement }) => {
  const { ai, calls, agentCalls, agreement, attachment, item, log, plan, say } = await sharedRoom();
  try {
    plan.kind = 'quick';
    plan.pieces[0].stage = 'glance';
    say(PEER, { plan });
    const docs = keepAgreement ? [agreement.docId, attachment.docId] : [attachment.docId];
    say(PEER, { looked: { round: SOURCE, items: [{ item: item.id, result: 'finding', same: false, docs }] } });
    val(await ai.checkAll({ dealId: 'd1' }));
    const line = log().find((line) => line.round === SOURCE && line.item === item.id);
    // #417: Reuse readable peer selections. Search only when no selected evidence can settle the item.
    if (keepAgreement) {
      const why = "doc_000000000000000000000002 left this PC's copy or is not available here.";
      expect(line).toMatchObject({ why });
      expect(val(await ai.checklist!('d1'))).toContainEqual(expect.objectContaining({
        id: item.id, result: 'satisfied', why,
      }));
      expect(agentCalls).toHaveLength(0);
      expect(calls.filter((call) => call.model === 'standard' && itemsIn(call).length).map(sentNames))
        .toEqual([[agreement.name]]);
    } else {
      expect(agentCalls.length).toBeGreaterThan(0);
    }
    expect(line).toMatchObject({ result: 'ok', where: [{ docId: agreement.docId }] });
  } finally {
    await ai.close();
  }
});

it('writes the document snapshot in new round plans', async () => {
  const { ai, docList, log } = await sharedRoom();
  try {
    val(await ai.firstPass('d1'));
    const plan = log().find((line) => line.plan)?.plan;
    expect(plan?.docList).toEqual(docList);
    expect(plan).not.toHaveProperty('core');
  } finally {
    await ai.close();
  }
});

async function heldBatch(reply: Parameters<typeof setup>[0], openingNumber = 1, gone?: { id: string; text: string }) {
  const shared = new Mem();
  const document = doc(1, 'Credit Agreement.pdf');
  const item = { id: 'margin', text: 'The margin is as agreed' };
  const docList = [document.docId];
  const { log, plan, say } = roundLog(shared, docList, item, gone);
  const read = deferred<void>();
  const mayClaim = deferred<boolean>();
  const claimed = deferred<void>();
  const mayReturn = deferred<void>();
  const time = { now: Date.parse(AT) };
  let paused = false;

  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { ai, repo, svc } = setup(reply, { d1: [document] }, {
    shared, installId: OFFICE, checklist: () => ({ broad: [item], product: [], sector: [] }),
    now: () => time.now, timing: { watch: WATCH, renew: WATCH, lapse: LAPSE },
    inTouch: () => {
      // The first batch look has read the log once the office is a member of the existing round.
      if (paused || !log().some((line) => line.member?.round === SOURCE && line.pc === OFFICE)) return true;
      paused = true;
      read.resolve();
      return mayClaim.promise;
    },
    wanted: async (_deal, ids) => {
      if (log().some((line) => line.claim?.keys.some((key) => key.startsWith(`${SOURCE}:`)))) {
        claimed.resolve();
        await mayReturn.promise;
      }
      return ids.includes(document.docId) ? [{ ...document, read: () => new TextEncoder().encode(document.name) }] : [];
    },
  });
  await deal(repo);
  say(OFFICE, { opening: { id: SOURCE, kind: 'first', by: OFFICE }, n: openingNumber });
  say(OFFICE, { plan: plan(SOURCE, OFFICE) });
  const run = ai.firstPass('d1');
  const close = async () => {
    mayClaim.resolve(true);
    mayReturn.resolve();
    await ai.close();
    await run;
    vi.useRealTimers();
  };
  return { ai, close, claimed, docList, item, log, mayClaim, mayReturn, plan, read, repo, run, say, svc, time };
}

it('drops a held batch when the PC wakes between reading the round and claiming the batch (#823)', async () => {
  const batch = await heldBatch((call) => ({ items: itemsIn(call).map((it) => ({ id: it.tag, ...OK(call) })) }));
  const { claimed, close, docList, item, log, mayClaim, mayReturn, read, run, say, time } = batch;
  try {
    await read.promise;
    time.now += LAPSE + 1;
    await vi.advanceTimersByTimeAsync(WATCH);
    expect(log().some((line) => line.member?.round === SOURCE && line.member.epoch === 2)).toBe(true);
    mayClaim.resolve(true);
    await claimed.promise;

    say(PEER, { item: item.id, result: 'ok', round: SOURCE });
    say(PEER, { done: { round: SOURCE, items: [item.id], docs: docList } });
    await vi.advanceTimersByTimeAsync(WATCH);

    mayReturn.resolve();
    expectOk(await run);
    expect(log().filter((line) => line.pc === OFFICE && line.item === item.id)).toEqual([]);
  } finally {
    await close();
  }
});

it('ends the model call still out on a round when the round ends for an older one (#2009)', async () => {
  const calls: (AbortSignal | undefined)[] = [];
  const called = deferred<void>();
  const answer = deferred<void>();
  const batch = await heldBatch(async (call) => {
    calls.push(currentStopSignal());
    called.resolve();
    const signal = currentStopSignal();
    await Promise.race([answer.promise, new Promise((resolve) => signal?.addEventListener('abort', resolve))]);
    // a cut call never answers: the service wait that saw the stop ends it
    if (signal?.aborted) await new Promise(() => undefined);
    return { items: itemsIn(call).map((it) => ({ id: it.tag, ...OK(call) })) };
  });
  const { close, log, mayClaim, mayReturn, plan, read, say } = batch;
  try {
    await read.promise;
    mayClaim.resolve(true);
    mayReturn.resolve();
    await called.promise;
    expect(calls[0]?.aborted).toBe(false);
    say(PEER, { plan: plan('r_A', PEER) });
    say(PEER, { member: { round: 'r_A', pc: PEER, epoch: 1, ok: true } });
    await vi.advanceTimersByTimeAsync(WATCH * 3);
    expect(log().some((line) => line.abandoned?.round === SOURCE && line.abandoned.to === 'r_A')).toBe(true);
    expect(calls[0]?.aborted).toBe(true);
    // the cut call is no failure of the first pass: it goes on in the older round
    await vi.waitFor(() => {
      expect(log().some((line) => line.member?.round === 'r_A' && line.pc === OFFICE)).toBe(true);
    }, inMemoryWait);
  } finally {
    answer.resolve();
    await close();
  }
});

it('a first pass follows a yield another PC recorded for its round (#2009)', async () => {
  const batch = await heldBatch((call) => ({ items: itemsIn(call).map((it) => ({ id: it.tag, ...OK(call) })) }));
  const { close, log, mayClaim, mayReturn, plan, read, say } = batch;
  try {
    await read.promise;
    const OLDER = 'r_A';
    say(PEER, { plan: plan(OLDER, PEER) });
    say(PEER, { member: { round: OLDER, pc: PEER, epoch: 1, ok: true } });
    // the round's starter is another PC here: it ends the round for the older one, and this PC only reads that
    say(PEER, { abandoned: { round: SOURCE, to: OLDER } });
    mayClaim.resolve(true);
    mayReturn.resolve();
    await vi.waitFor(() => {
      expect(log().some((line) => line.member?.round === OLDER && line.pc === OFFICE)).toBe(true);
    }, inMemoryWait);
  } finally {
    await close();
  }
});

it('a chain of yields ends in the oldest live round, each step written once (#2009)', async () => {
  const batch = await heldBatch((call) => ({ items: itemsIn(call).map((it) => ({ id: it.tag, ...OK(call) })) }));
  const { close, log, mayClaim, mayReturn, plan, read, say, time } = batch;
  try {
    await read.promise;
    const MIDDLE = 'r_AB';
    const OLDEST = 'r_AA';
    say(PEER, { plan: plan(MIDDLE, PEER) });
    say(PEER, { member: { round: MIDDLE, pc: PEER, epoch: 1, ok: true } });
    // the middle round's one piece is claimed by its starter, so this PC watches it and does not finish it
    say(PEER, { claim: { keys: [`${MIDDLE}:block:check:0`], pc: PEER, until: '2099-01-01T00:00:00.000Z' } });
    await vi.advanceTimersByTimeAsync(WATCH * 3);
    mayClaim.resolve(true);
    mayReturn.resolve();
    await vi.advanceTimersByTimeAsync(WATCH * 3);
    expect(log().some((line) => line.member?.round === MIDDLE && line.pc === OFFICE)).toBe(true);
    // the middle round's starter goes quiet; a third PC is live in an older round
    time.now += LAPSE + 1;
    const at = new Date(time.now).toISOString();
    say('third', { plan: plan(OLDEST, 'third'), at } as never);
    say('third', { member: { round: OLDEST, pc: 'third', epoch: 1, ok: true }, at } as never);
    await vi.advanceTimersByTimeAsync(WATCH * 6);
    const yields = log().filter((line) => line.pc === OFFICE && line.abandoned?.to);
    expect(yields.map((line) => line.abandoned)).toEqual([
      { round: SOURCE, to: MIDDLE },
      { round: MIDDLE, to: OLDEST },
    ]);
    expect(log().some((line) => line.member?.round === OLDEST && line.pc === OFFICE)).toBe(true);
  } finally {
    await close();
  }
});

it('writes nothing for a round another PC ended while a batch was out, before the watch ran (#2009)', async () => {
  const batch = await heldBatch((call) => ({ items: itemsIn(call).map((it) => ({ id: it.tag, ...OK(call) })) }));
  const { claimed, close, item, log, mayClaim, mayReturn, read, say } = batch;
  try {
    await read.promise;
    mayClaim.resolve(true);
    await claimed.promise;
    // another PC ends the round while the batch is out; no watcher tick has run since
    say(PEER, { abandoned: { round: SOURCE } });
    mayReturn.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(log().filter((line) => line.pc === OFFICE && line.item === item.id && line.round === SOURCE)).toEqual([]);
  } finally {
    await close();
  }
});

it('writes nothing for a round another PC ended during the model call, in a batch that skips a removed item (#2009)', async () => {
  const gone = { id: 'removed', text: 'An item taken off the checklist' };
  const batch = await heldBatch((call) => ({ items: itemsIn(call).map((it) => ({ id: it.tag, ...OK(call) })) }), 1, gone);
  const { claimed, close, item, log, mayClaim, mayReturn, read, say } = batch;
  try {
    await read.promise;
    mayClaim.resolve(true);
    await claimed.promise;
    // the round ends while the model call is out: the skipped line must not have spent the batch's read of the log
    say(PEER, { abandoned: { round: SOURCE } });
    mayReturn.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(log().filter((line) => line.pc === OFFICE && line.item === item.id && line.round === SOURCE)).toEqual([]);
  } finally {
    await close();
  }
});

it('ends its round for an older round of the same kind; the first pass goes on there (#2009)', async () => {
  const batch = await heldBatch((call) => ({ items: itemsIn(call).map((it) => ({ id: it.tag, ...OK(call) })) }));
  const { close, log, plan, read, say } = batch;
  try {
    await read.promise;
    const OLDER = 'r_A';
    say(PEER, { plan: plan(OLDER, PEER) });
    say(PEER, { member: { round: OLDER, pc: PEER, epoch: 1, ok: true } });
    await vi.advanceTimersByTimeAsync(WATCH * 3);
    const lines = log();
    const yieldAt = lines.findIndex((line) => line.abandoned?.round === SOURCE);
    expect(lines[yieldAt]?.abandoned).toEqual({ round: SOURCE, to: OLDER });
    // nothing of the ended round is written after it: no member line for it follows
    expect(lines.slice(yieldAt + 1).some((line) => line.member?.round === SOURCE && line.pc === OFFICE)).toBe(false);
    // the batch it had out ended with the round, and its first pass goes on in the older round as a member
    batch.mayClaim.resolve(true);
    batch.mayReturn.resolve();
    await vi.advanceTimersByTimeAsync(WATCH * 3);
    expect(log().some((line) => line.member?.round === OLDER && line.pc === OFFICE)).toBe(true);
  } finally {
    await close();
  }
});

it.each(['converse', 'complete'] as const)(
  'blocks a batch write when the peer ends the round during a later %s call (#2268)',
  async (method) => {
    const shared = new Mem();
    const document = doc(1, 'Credit Agreement.pdf');
    const items = Array.from({ length: control.limits.checkBatch + 1 }, (_, index) => ({
      id: `item-${index}`, text: `Confirm covenant ${index + 1}`,
    }));
    const last = items.at(-1)!;
    const { log, plan, say } = roundLog(shared, [document.docId], last);
    const round = plan(SOURCE, OFFICE);
    round.pieces = items.map(({ id, text }) => ({ key: `item:${id}`, text, reason: 'new', stage: 'check' }));
    const reply = ({ prompt }: { prompt: string }) => {
      const asked = recordsIn(prompt).filter(({ tag }) => items.some(({ id }) => id === tag));
      if (asked.some(({ tag }) => tag === last.id)) say(PEER, { abandoned: { round: SOURCE } });
      return JSON.stringify({ items: asked.map(({ tag }) => ({ id: tag, result: 'gap' })) });
    };
    const service = new StandInService(reply);
    if (method === 'complete') Object.assign(service, { converse: undefined });
    const { ai, repo } = setup(() => ({}), { d1: [document] }, {
      service, shared, installId: OFFICE, now: () => Date.parse(AT), gate: createGate({ max: () => 1 }),
      checklist: () => ({ broad: items, product: [], sector: [] }),
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await deal(repo);
      say(OFFICE, { plan: round });
      expectOk(await ai.firstPass('d1'));
      expect(log().some((line) => line.abandoned?.round === SOURCE && line.pc === PEER)).toBe(true);
      const written = log().filter((line) => line.round === SOURCE && line.item);
      expect(written.map((line) => line.item)).toEqual(items.slice(0, -1).map(({ id }) => id));
      expect(service.calls).toHaveLength(2);
      // a batch's conversation is released when the batch ends (#2275), so the route shows in how many were begun
      expect(service.conversationsBegun).toBe(method === 'converse' ? 2 : 0);
    } finally {
      await ai.close();
      vi.useRealTimers();
    }
  },
);
