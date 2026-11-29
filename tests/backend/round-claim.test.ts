// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { docsHash, type RLine, type RoundDef } from '../../src/backend/rounds';
import { checkLines, deal, doc, itemsIn, Mem, OK, setup } from './reviewKit';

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
    id, by, kind: 'first', docs, docList, core: { key: docs, ids: docList }, block: 1,
    pieces: [{ key: `item:${item.id}`, text: item.text, reason: 'new', stage: 'check' }],
  });
  const log = (): RLine[] => checkLines(shared);
  const say = (pc: string, line: Omit<RLine, 'at'>) => {
    const n = Math.max(0, ...log().map((entry) => entry.n ?? 0)) + 1;
    shared.append(`checks-${pc}-d1.jsonl`, `${JSON.stringify({ v: 1, at: AT, pc, n, ...line })}\n`);
  };
  return { log, plan, say };
}

async function heldBatch(reply: Parameters<typeof setup>[0]) {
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
  const { ai, repo } = setup(reply, { d1: [document] }, {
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
  say(OFFICE, { plan: plan(SOURCE, OFFICE) });
  const run = ai.firstPass('d1');
  const close = async () => {
    mayClaim.resolve(true);
    mayReturn.resolve();
    await ai.close();
    await run;
    vi.useRealTimers();
  };
  return { ai, close, claimed, docList, item, log, mayClaim, mayReturn, plan, read, run, say, time };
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
