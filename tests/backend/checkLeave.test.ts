// @vitest-environment node
// #2009: a caller's stop ends the check round its command began. The PC leaves the round at once, so no paid batch
// starts after the stop; with no other PC live in it the round is written off, finished batches stay recorded, no PC
// takes the round over, and the next check begins a fresh round. Scale: 120 items on a 2,000-question deal.
import { afterEach, expect, it, vi } from 'vitest';
import { withStopSignal } from '../../src/backend/signInToken';
import { checkLines, deal, Mem, val } from './reviewKit';
import { closeRooms, ITEMS, questions, room, type Room } from './checkStopKit';

afterEach(closeRooms);

const QUESTIONS = 2000;
const STOPPED = { ok: false, error: { kind: 'failed', reason: 'stopped', message: 'The caller went away' } };
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const roundsBegun = (shared: Mem) => checkLines(shared).filter((l) => l.plan).map((l) => l.plan.id as string);
const linesOf = (shared: Mem, key: string, round: string) => checkLines(shared).filter((l) => l[key]?.round === round);
const resultsIn = (shared: Mem, round: string) => checkLines(shared).filter((l) => l.item && l.round === round);

/** A deal with its first pass done, on one PC, whose model calls are counted from `counting.from` on. */
async function checkedDeal(shared: Mem, pc = 'office', extra: object = {}) {
  const a = await room(pc, shared, extra);
  await deal(a.repo);
  await questions(a.repo, QUESTIONS);
  val(await a.ai.firstPass('d1'));
  return a;
}

/** Counts the model calls made once `after.on` is set. */
function countAfter(a: Room) {
  const after = { on: false, calls: 0 };
  const answer = a.svc.script;
  a.svc.script = async (c) => {
    if (after.on) after.calls += 1;
    return answer(c);
  };
  return after;
}

/** Starts a deep check under `stop` whose third model call is held, and waits for it to be held. */
async function heldCheck(a: Room, stop: AbortController) {
  let calls = 0;
  const answer = a.svc.script;
  a.svc.script = async (c) => {
    calls += 1;
    if (calls === 3) a.model.state.hold = true;
    return answer(c);
  };
  const check = withStopSignal(stop.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  await vi.waitFor(() => expect(a.model.state.held).toBe(1));
  return check;
}

it(`a caller's stop mid-share ends the round the check began: no model call after it, and the next check finishes`,
  async () => {
    const shared = new Mem();
    const a = await checkedDeal(shared);
    const after = countAfter(a);
    a.ai.watchDeals();
    const stop = new AbortController();
    const check = heldCheck(a, stop);
    await vi.waitFor(() => expect(a.model.state.held).toBe(1));
    const [round] = roundsBegun(shared).slice(-1);
    const finished = resultsIn(shared, round).length;
    after.on = true;
    stop.abort(new Error('The caller went away'));
    expect(await check).toEqual(STOPPED);
    a.model.state.hold = false;
    await pause(300);
    expect(after.calls).toBe(0);
    expect(linesOf(shared, 'left', round)).toEqual([expect.objectContaining({ left: { round, pc: 'office' } })]);
    expect(linesOf(shared, 'abandoned', round)).toHaveLength(1);
    expect(finished).toBeGreaterThan(0);
    expect(resultsIn(shared, round)).toHaveLength(finished);
    after.on = false;
    const next = val(await a.ai.checkAll({ dealId: 'd1', deep: true }));
    expect(next.itemsInRound).toBe(ITEMS);
    expect(roundsBegun(shared).slice(-1)[0]).not.toBe(round);
  }, 30_000);

it('another PC live in the round: the stopped PC writes `left` only, and the other PC finishes the round', async () => {
  const shared = new Mem();
  const a = await checkedDeal(shared);
  const b = await room('home', shared, { repo: a.repo });
  const stop = new AbortController();
  const check = heldCheck(a, stop);
  await vi.waitFor(() => expect(a.model.state.held).toBe(1));
  const [round] = roundsBegun(shared).slice(-1);
  const other = b.ai.checkAll({ dealId: 'd1', deep: true });
  await vi.waitFor(() => expect(checkLines(shared).some((l) => l.member?.round === round && l.member.pc === 'home'))
    .toBe(true));
  stop.abort(new Error('The caller went away'));
  expect(await check).toEqual(STOPPED);
  a.model.state.hold = false;
  expect(val(await other).itemsInRound).toBe(ITEMS);
  expect(linesOf(shared, 'left', round)).toHaveLength(1);
  expect(linesOf(shared, 'abandoned', round)).toEqual([]);
  expect(checkLines(shared).some((l) => l.done?.round === round)).toBe(true);
}, 30_000);

it('a check that only joined a round another PC began stops alone: the round goes on and ends', async () => {
  const shared = new Mem();
  const a = await checkedDeal(shared);
  const b = await room('home', shared, { repo: a.repo });
  b.model.state.hold = true;
  const other = b.ai.checkAll({ dealId: 'd1', deep: true });
  await vi.waitFor(() => expect(b.model.state.held).toBeGreaterThan(0));
  const [round] = roundsBegun(shared).slice(-1);
  const stop = new AbortController();
  const joined = withStopSignal(stop.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  await vi.waitFor(() => expect(checkLines(shared).some((l) => l.member?.round === round && l.member.pc === 'office'))
    .toBe(true));
  stop.abort(new Error('The caller went away'));
  expect(await joined).toEqual(STOPPED);
  b.model.state.hold = false;
  expect(val(await other).itemsInRound).toBe(ITEMS);
  expect(linesOf(shared, 'left', round)).toEqual([]);
  expect(linesOf(shared, 'abandoned', round)).toEqual([]);
}, 30_000);

it('the first pass joined the round on this PC: the stopped check leaves it to the first pass, which ends it',
  async () => {
    const shared = new Mem();
    const a = await checkedDeal(shared);
    const stop = new AbortController();
    const check = heldCheck(a, stop);
    await vi.waitFor(() => expect(a.model.state.held).toBe(1));
    const [round] = roundsBegun(shared).slice(-1);
    const pass = a.ai.firstPass('d1');
    await pause(100);
    stop.abort(new Error('The caller went away'));
    expect(await check).toEqual(STOPPED);
    a.model.state.hold = false;
    expect((await pass).ok).toBe(true);
    expect(linesOf(shared, 'left', round)).toEqual([]);
    expect(linesOf(shared, 'abandoned', round)).toEqual([]);
    expect(checkLines(shared).some((l) => l.done?.round === round)).toBe(true);
  }, 30_000);

it('a recheck of chosen items its caller stopped ends its round too', async () => {
  const shared = new Mem();
  const a = await checkedDeal(shared);
  const after = countAfter(a);
  const chosen = Array.from({ length: 40 }, (_, i) => `c${i + 1}`);
  const stop = new AbortController();
  let calls = 0;
  const answer = a.svc.script;
  a.svc.script = async (c) => {
    calls += 1;
    if (calls === 2) a.model.state.hold = true;
    return answer(c);
  };
  const check = withStopSignal(stop.signal, () => a.ai.checkAll({ dealId: 'd1', items: chosen }));
  await vi.waitFor(() => expect(a.model.state.held).toBe(1));
  const [round] = roundsBegun(shared).slice(-1);
  after.on = true;
  stop.abort(new Error('The caller went away'));
  expect(await check).toEqual(STOPPED);
  a.model.state.hold = false;
  await pause(300);
  expect(after.calls).toBe(0);
  expect(linesOf(shared, 'abandoned', round)).toHaveLength(1);
}, 30_000);

it('a host stop leaves the round resumable, even when the caller stopped as well', async () => {
  const shared = new Mem();
  const stopping = new AbortController();
  const a = await checkedDeal(shared, 'office', { stopping: stopping.signal });
  const stop = new AbortController();
  const check = heldCheck(a, stop);
  await vi.waitFor(() => expect(a.model.state.held).toBe(1));
  const [round] = roundsBegun(shared).slice(-1);
  stopping.abort(new Error('The host is stopping'));
  stop.abort(new Error('The caller went away'));
  expect((await check).ok).toBe(false);
  a.model.state.hold = false;
  await a.ai.close();
  expect(linesOf(shared, 'abandoned', round)).toEqual([]);
  expect(linesOf(shared, 'left', round)).toHaveLength(1);
}, 30_000);

it('a check stopped while it waits behind another PC\'s round leaves nothing: that round goes on', async () => {
  const shared = new Mem();
  const a = await checkedDeal(shared);
  const b = await room('home', shared, { repo: a.repo });
  b.model.state.hold = true;
  const quick = b.ai.checkAll({ dealId: 'd1', deep: false });
  await vi.waitFor(() => expect(b.model.state.held).toBeGreaterThan(0));
  const [round] = roundsBegun(shared).slice(-1);
  const stop = new AbortController();
  const deep = withStopSignal(stop.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  await vi.waitFor(() => expect(checkLines(shared).some((l) => l.wanted)).toBe(true));
  stop.abort(new Error('The caller went away'));
  expect(await deep).toEqual(STOPPED);
  b.model.state.hold = false;
  expect((await quick).ok).toBe(true);
  expect(checkLines(shared).some((l) => l.left || l.abandoned?.round === round)).toBe(false);
}, 30_000);

/** A shared folder on which the stop fires just as a round's plan is written: the stop lands while the round begins. */
class StopsAtPlan extends Mem {
  stop?: AbortController;
  append(n: string, t: string) {
    if (this.stop && t.includes('"plan"')) {
      this.stop.abort(new Error('The caller went away'));
      this.stop = undefined;
    }
    return super.append(n, t);
  }
}

it('a stop that lands while the check begins its round ends that round, and no model call follows', async () => {
  const shared = new StopsAtPlan();
  const a = await checkedDeal(shared);
  const after = countAfter(a);
  const stop = new AbortController();
  shared.stop = stop;
  after.on = true;
  expect(await withStopSignal(stop.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }))).toEqual(STOPPED);
  const [round] = roundsBegun(shared).slice(-1);
  await pause(300);
  expect(after.calls).toBe(0);
  expect(linesOf(shared, 'abandoned', round)).toHaveLength(1);
}, 30_000);
