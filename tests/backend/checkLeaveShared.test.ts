// @vitest-environment node
// #2009: a check its caller stopped leaves only a round it began and has to itself. A round the detached poll check
// on this PC also works, or one this PC took over from a PC that went quiet, goes on and ends; a check of what the
// latest check left out (`rest`) that began its round ends it like any other. Scale: 120 items on a 2,000-question
// deal.
import { afterEach, expect, it, vi } from 'vitest';
import { currentStopSignal, withStopSignal } from '../../src/backend/signInToken';
import { checkLines, itemsIn, Mem, val } from './reviewKit';
import {
  checkedDeal, closeRooms, countAfter, heldCheck, ITEMS, linesOf, pause, room, roundsBegun, STOPPED, type Room,
} from './checkStopKit';

afterEach(closeRooms);

/** Counts the checks under `under` (a caller's stop, or none) that read the deal's findings to start, from now on. */
function opensOf(a: Room, under: AbortSignal | undefined) {
  const opened = { count: 0 };
  const list = a.repo.list.bind(a.repo);
  a.repo.list = (kind, dealId) => {
    if (kind === 'tombstone' && currentStopSignal() === under) opened.count += 1;
    return list(kind, dealId);
  };
  return opened;
}

const stopNow = (stop: AbortController) => stop.abort(new Error('The caller went away'));

it('the detached poll check on this PC joined the round: the stopped check leaves it to that check, which ends it',
  async () => {
    const shared = new Mem();
    const a = await checkedDeal(shared);
    const stop = new AbortController();
    const check = heldCheck(a, stop);
    await vi.waitFor(() => expect(a.model.state.held).toBe(1));
    const [round] = roundsBegun(shared).slice(-1);
    // the poll's check runs outside any caller's stop, as a detached run does
    const { check: detached } = await joinedNow(a, undefined);
    stopNow(stop);
    expect(await check).toEqual(STOPPED);
    a.model.state.hold = false;
    expect(val(await detached).itemsInRound).toBe(ITEMS);
    expect(linesOf(shared, 'left', round)).toEqual([]);
    expect(linesOf(shared, 'abandoned', round)).toEqual([]);
  }, 30_000);

/**
 * Starts a check under `stop` (none: a detached run), and waits until it has read the deal to start and, one turn of
 * the event loop on, joined its round: from reading the deal it joins with no timer or file wait between.
 */
async function joinedNow(a: Room, stop: AbortController | undefined) {
  const opened = opensOf(a, stop?.signal);
  const go = () => a.ai.checkAll({ dealId: 'd1', deep: true });
  const check = stop ? withStopSignal(stop.signal, go) : go();
  await vi.waitFor(() => expect(opened.count).toBe(1));
  await new Promise((turn) => setImmediate(turn));
  return { check };
}

const memberLine = (shared: Mem, round: string, pc: string) =>
  checkLines(shared).some((l) => l.member?.round === round && l.member.pc === pc);

it('a round this PC took over from a PC that left goes on when a check that joined it is stopped', async () => {
  const shared = new Mem();
  const a = await checkedDeal(shared);
  const b = await room('home', shared, { repo: a.repo });
  b.model.state.hold = true;
  const gone = b.ai.checkAll({ dealId: 'd1', deep: true });
  await vi.waitFor(() => expect(b.model.state.held).toBeGreaterThan(0));
  const [round] = roundsBegun(shared).slice(-1);
  await b.ai.close();
  // this PC takes the round over; its batches are held, so the round is still open when the check joins it
  a.model.state.hold = true;
  a.ai.watchDeals();
  await vi.waitFor(() => expect(memberLine(shared, round, 'office')).toBe(true));
  await vi.waitFor(() => expect(a.model.state.held).toBeGreaterThan(0));
  const stop = new AbortController();
  const { check: joined } = await joinedNow(a, stop);
  stopNow(stop);
  expect(await joined).toEqual(STOPPED);
  a.model.state.hold = false;
  await vi.waitFor(() => expect(linesOf(shared, 'done', round)).toHaveLength(1), { timeout: 10_000 });
  expect(linesOf(shared, 'left', round).map((l) => l.left.pc)).toEqual(['home']);
  expect(linesOf(shared, 'abandoned', round)).toEqual([]);
  b.model.state.hold = false;
  expect((await gone).ok).toBe(false);
}, 30_000);

/** Leaves out the answers on the deal's first `count` items while `leaving.on` is set. */
function leavesOut(a: Room, count: number) {
  const leaving = { on: false };
  const answer = a.svc.script;
  const first = new Set(Array.from({ length: count }, (_, i) => `Checklist point ${i + 1} on the loan`));
  a.svc.script = async (c) => {
    const reply = await answer(c);
    if (!leaving.on || !itemsIn(c).length) return reply;
    const omitted = new Set(itemsIn(c).filter((it) => first.has(it.text)).map((it) => it.tag));
    const rows: { id: string }[] = JSON.parse(reply).items;
    return JSON.stringify({ items: rows.filter((row) => !omitted.has(row.id)) });
  };
  return leaving;
}

it('a check of what the latest check left out, stopped by its caller, ends the round it began', async () => {
  const shared = new Mem();
  const a = await checkedDeal(shared);
  const leaving = leavesOut(a, 40);
  leaving.on = true;
  expect(val(await a.ai.checkAll({ dealId: 'd1', deep: true })).unchecked?.items).toBe(40);
  leaving.on = false;
  const after = countAfter(a);
  const stop = new AbortController();
  const check = heldCheck(a, stop, { dealId: 'd1', only: 'left' });
  await vi.waitFor(() => expect(a.model.state.held).toBeGreaterThan(0));
  const [round] = roundsBegun(shared).slice(-1);
  after.on = true;
  stopNow(stop);
  expect(await check).toEqual(STOPPED);
  a.model.state.hold = false;
  await pause(300);
  expect(after.calls).toBe(0);
  expect(linesOf(shared, 'abandoned', round)).toHaveLength(1);
}, 30_000);
