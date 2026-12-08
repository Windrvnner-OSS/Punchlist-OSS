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
