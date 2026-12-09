// @vitest-environment node
import { expect, expectTypeOf, it, vi } from 'vitest';
import { docsHash, type RLine, type RoundDef, view } from '../../src/backend/rounds';
import { checkLines, deal, doc, itemsIn, Mem, nth, OK, setup, val } from './reviewKit';
import { noted } from '../../src/ports/errorNotes';
import { realDiskWait, waitedTestTimeout } from './waits';

const OFFICE = 'office';
const PEER = 'peer';
const SOURCE = 'r_B';
const KEPT = 'r_A';
const AT = '2026-11-12T09:00:00.000Z';
const WATCH = 20;
const LAPSE = 1000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((ready) => { resolve = ready; });
  return { promise, resolve };
}

function roundLog(shared: Mem, docList: string[], item: { id: string; text: string }) {
  const docs = docsHash(docList);
  const plan = (id: string, by: string): RoundDef => ({
    id, by, kind: 'first', docs, docList,
    sample: { percent: 10, least: 5 }, block: 1,
    pieces: [{ key: `item:${item.id}`, text: item.text, reason: 'new', stage: 'check' }],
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
      () => expect(log().find((line) => line.member?.pc === OFFICE)?.member?.ok).toBe(false),
      realDiskWait,
    );
    expect(log().some((line) => line.claim?.keys.some((key) => key.startsWith(`${SOURCE}:`)))).toBe(false);
    recs.d1.push(attachment);
    val(await run);
    await vi.waitFor(() => expect(log().some((line) => line.done?.round === SOURCE)).toBe(true), realDiskWait);
    expect(log().find((line) => line.member?.ok)?.member?.round).toBe(SOURCE);
    expect(log().some((line) => line.pc === OFFICE && line.claim?.keys.some((key) => key.startsWith(`${SOURCE}:`))))
      .toBe(true);
  } finally {
    await ai.close();
    await run;
  }
}, waitedTestTimeout);

it('searches again when a peer’s item look cites a document missing locally', async () => {
  const { ai, agentCalls, agreement, attachment, item, log, plan, say } = await sharedRoom();
  try {
    plan.kind = 'quick';
    plan.pieces[0].stage = 'glance';
    say(PEER, { plan });
    say(PEER, { looked: { round: SOURCE, items: [
      { item: item.id, result: 'finding', same: false, docs: [agreement.docId, attachment.docId] },
    ] } });
    val(await ai.checkAll({ dealId: 'd1' }));
    expect(agentCalls.length).toBeGreaterThan(0);
    expect(log().find((line) => line.round === SOURCE && line.item === item.id))
      .toMatchObject({ where: [{ docId: agreement.docId }] });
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

async function heldBatch(reply: Parameters<typeof setup>[0], openingNumber = 1) {
  const shared = new Mem();
  const document = doc(1, 'Credit Agreement.pdf');
  const item = { id: 'margin', text: 'The margin is as agreed' };
  const docList = [document.docId];
  const { log, plan, say } = roundLog(shared, docList, item);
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

it('drops a late merged result when the PC wakes between reading the round and claiming the batch (#823)', async () => {
  const batch = await heldBatch((call) => ({ items: itemsIn(call).map((it) => ({ id: it.tag, ...OK(call) })) }));
  const { claimed, close, docList, item, log, mayClaim, mayReturn, plan, read, run, say, time } = batch;
  try {
    await read.promise;
    time.now += LAPSE + 1;
    await vi.advanceTimersByTimeAsync(WATCH);
    expect(log().some((line) => line.member?.round === SOURCE && line.member.epoch === 2)).toBe(true);
    mayClaim.resolve(true);
    await claimed.promise;

    say(PEER, { plan: plan(KEPT, PEER) });
    await vi.advanceTimersByTimeAsync(WATCH);
    expect(log().some((line) => line.member?.round === KEPT && line.pc === OFFICE)).toBe(true);
    say(PEER, { item: item.id, result: 'ok', round: KEPT });
    say(PEER, { done: { round: KEPT, items: [item.id], docs: docList } });
    await vi.advanceTimersByTimeAsync(WATCH);

    mayReturn.resolve();
    expect((await run).ok).toBe(true);
    expect(log().filter((line) => line.pc === OFFICE && line.item === item.id)).toEqual([]);
  } finally {
    await close();
  }
});

it('reads the revised deal and checklist when a background share resumes in the kept round', async () => {
  const batch = await heldBatch((call) => ({ items: itemsIn(call).map((it) => ({ id: it.tag, ...OK(call) })) }));
  const { claimed, close, log, mayClaim, mayReturn, plan, read, repo, say, svc, time } = batch;
  try {
    await read.promise;
    mayClaim.resolve(true);
    await claimed.promise;
    const stored = val(await repo.get('deal', 'd1'))!;
    const listRead = vi.spyOn(repo, 'list');
    val(await repo.transaction({ writes: [{
      kind: 'deal', id: 'd1', expectedRev: stored.rev,
      data: { ...stored.envelope.data as object, memory: [{ topic: 'parties', text: '- Target: Revised party' }] },
    }] }));
    say(PEER, { plan: plan(KEPT, PEER) });
    await vi.advanceTimersByTimeAsync(WATCH);
    expect(log().some((line) => line.member?.round === KEPT && line.pc === OFFICE)).toBe(true);
    // Drop the old batch, whose result could otherwise settle the kept round without a new read.
    time.now += LAPSE + 1;
    await vi.advanceTimersByTimeAsync(WATCH * 2);
    mayReturn.resolve();
    await vi.waitFor(() => {
      expect(svc.calls.some((call) => call.shared?.includes('- Target: Revised party'))).toBe(true);
    }, realDiskWait);
    expect(listRead.mock.calls.some(([kind]) => kind === 'item')).toBe(true);
  } finally {
    await close();
  }
}, waitedTestTimeout);

type HeldBatch = Awaited<ReturnType<typeof heldBatch>>;

function finishRound({ docList, item, say }: HeldBatch, round: string) {
  const pass = { item: item.id, result: 'ok' as const, docs: docList, round };
  say(PEER, pass);
  say(PEER, { done: { round, items: [item.id], docs: docList } });
  return pass;
}

function finishChain(batch: HeldBatch) {
  const { plan, say } = batch;
  let target = KEPT;
  for (let index = 51; index > 0; index--) {
    const next = `r_0${String(index).padStart(3, '0')}`;
    say(next, { plan: plan(next, next) });
    say(next, { merged: { round: target, into: next, extra: [] } });
    target = next;
  }
  return [finishRound(batch, target)];
}

function finishCompetingMerges(batch: HeldBatch, alternateFirst: boolean, laterCheck: boolean) {
  const { plan, say } = batch;
  const original = 'r_0001';
  const alternate = 'r_0000';
  const independent = 'r_later';
  const alternateMerge = { merged: { round: KEPT, into: alternate, extra: [] } };

  say(alternate, { opening: { id: alternate, kind: 'first', by: alternate } });
  say(original, { plan: plan(original, original) });
  if (laterCheck) say(PEER, { plan: { ...plan(independent, PEER), kind: 'deep' } });
  say(alternate, { plan: plan(alternate, alternate) });

  if (alternateFirst) say(alternate, alternateMerge);
  say(original, { merged: { round: KEPT, into: original, extra: [] } });
  const originalPass = finishRound(batch, original);
  if (!alternateFirst) say(alternate, alternateMerge);
  const alternatePass = finishRound(batch, alternate);
  if (laterCheck) finishRound(batch, independent);
  return [alternatePass, originalPass];
}

function finishWithYieldedOpening(batch: HeldBatch) {
  const { plan, say } = batch;
  const yielded = 'r_Z';
  const independent = 'r_deep';
  // These lines arrive after the office already started the batch, with their original sequence numbers.
  say(yielded, { opening: { id: yielded, kind: 'first', by: yielded }, n: 1 });
  say(independent, { opening: { id: independent, kind: 'deep', by: independent }, n: 2 });
  say(independent, { plan: { ...plan(independent, independent), kind: 'deep' }, n: 3 });
  say(yielded, { merged: { round: yielded, into: KEPT, extra: [] } });
  finishRound(batch, KEPT);
  finishRound(batch, independent);
  return [];
}

it.each([
  { name: '51 merges', finish: finishChain, keep: true },
  {
    name: 'competing merge records',
    finish: (batch: HeldBatch) => finishCompetingMerges(batch, false, false),
    keep: true,
  },
  {
    name: 'competing merges and a later check',
    finish: (batch: HeldBatch) => finishCompetingMerges(batch, false, true),
    keep: false,
  },
  {
    name: 'reversed competing merges and a later check',
    finish: (batch: HeldBatch) => finishCompetingMerges(batch, true, true),
    keep: false,
  },
  { name: 'a yielded opening and a later check', finish: finishWithYieldedOpening, keep: false, openingNumber: 9 },
])('decides whether to keep a held finding after $name (#1457)', async ({ finish, keep, openingNumber }) => {
  const batch = await heldBatch((call) => ({
    items: itemsIn(call).map(({ tag }) => ({
      id: tag, result: 'finding', title: 'Credit margin exceeds the agreed rate', workstream: 'Legal',
      body: ['The margin is 3.25%. [1]'], next: '', sources: [{ doc: nth(call, 1), page: 1 }],
    })),
  }), openingNumber);
  const { ai, close, claimed, item, log, mayClaim, mayReturn, plan, read, run, say } = batch;
  try {
    await read.promise;
    mayClaim.resolve(true);
    await claimed.promise;
    say(PEER, { plan: plan(KEPT, PEER) });
    await vi.advanceTimersByTimeAsync(WATCH);
    expect(log().some((line) => line.member?.round === KEPT && line.pc === OFFICE)).toBe(true);

    const passes = finish(batch);
    await vi.advanceTimersByTimeAsync(WATCH);

    mayReturn.resolve();
    val(await run);
    const wroteFinding = log().some((line) => line.pc === OFFICE && line.item === item.id && line.result === 'finding');
    expect(wroteFinding).toBe(keep);
    if (keep) {
      for (const pass of passes) say(PEER, pass);
    }
    expect(val(await ai.checklist('d1')).find((row) => row.id === item.id)?.result)
      .toBe(keep ? 'finding' : 'satisfied');
  } finally {
    await close();
  }
});

const damagedMerges: [string, { round: string; into: string }[]][] = [
  ['a round merged into itself', [{ round: 'r_Q', into: 'r_Q' }]],
  ['two rounds merged into each other', [{ round: 'r_Q', into: 'r_P' }, { round: 'r_P', into: 'r_Q' }]],
];

/** Counts reads once armed, and fails them past a bound, so a loop over the log fails a test instead of hanging it. */
class LoopGuard extends Mem {
  armed = false;
  reads = 0;
  private count() {
    if (this.armed && ++this.reads > 2000) throw new Error('the log was read in a loop');
  }
  read(name: string) {
    this.count();
    return super.read(name);
  }
  list() {
    this.count();
    return super.list();
  }
  size(name: string) {
    this.count();
    return super.size(name);
  }
}

it.each(damagedMerges)('a check request still returns when the log holds %s (#1457)', async (_name, merges) => {
  const shared = new LoopGuard();
  const document = doc(1, 'Credit Agreement.pdf');
  const item = { id: 'margin', text: 'The margin is as agreed' };
  const docs = docsHash([document.docId]);
  const { log, say } = roundLog(shared, [document.docId], item);
  const gate = deferred<void>();
  const { ai, repo } = setup((call) => ({ items: itemsIn(call).map((it) => ({ id: it.tag, ...OK(call) })) }),
    { d1: [document] }, {
      shared,
      installId: OFFICE,
      checklist: () => ({ broad: [item], product: [], sector: [] }),
      now: () => Date.parse(AT),
      wanted: async (_deal, ids) => {
        await gate.promise;
        const read = () => new TextEncoder().encode(document.name);
        return ids.includes(document.docId) ? [{ ...document, read }] : [];
      },
    });
  await deal(repo);
  const plan = (id: string): RoundDef => ({
    id, by: PEER, kind: 'quick', docs, docList: [document.docId],
    sample: { percent: 10, least: 5 }, block: 1,
    pieces: [{ key: `item:${item.id}`, text: item.text, reason: 'new', stage: 'check' }],
  });
  say(PEER, { plan: plan('r_Q') });
  const run = ai.checkAll({ dealId: 'd1' });
  const joined = async () => {
    while (!log().some((line) => line.member?.round === 'r_Q' && line.pc === OFFICE)) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  await joined();
  say(PEER, { plan: plan('r_P') });
  for (const merged of merges) say(PEER, { merged: { ...merged, extra: [] } });
  shared.armed = true;
  gate.resolve();
  // a loop in the log must not keep the request waiting for ever
  await run.catch((error) => noted(error, 'a failure this test lets happen'));
  expect(shared.reads).toBeLessThan(2000);
  await ai.close();
}, 15000);
