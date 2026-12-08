// What the check stop tests share (#2009): a deal of 120 checklist items on the real backend, one PC per install on a
// shared folder, and a stand-in model whose calls can be held until their stop.
import { expect, vi } from 'vitest';
import { stopCut } from '../../src/backend/stopCut';
import { currentStopSignal, withStopSignal } from '../../src/backend/signInToken';
import type { Repository } from '../../src/ports';
import { checkLines, deal, doc, itemsIn, Mem, OK, qid, setup, val, type Call } from './reviewKit';

export const ITEMS = 120;
const items = Array.from({ length: ITEMS }, (_, i) => ({
  id: `c${i + 1}`, text: `Checklist point ${i + 1} on the loan`,
}));
const timing = { watch: 20, renew: 20, lapse: 1000 };
const opened: { close(): Promise<void> }[] = [];

/** Closes every backend a test opened: run after each test. */
export async function closeRooms() {
  await Promise.all(opened.splice(0).map((ai) => ai.close()));
}

/** A model whose calls answer at once until `hold` is set; a held call ends only when its stop aborts. */
function heldModel() {
  const state = { hold: false, held: 0 };
  const wrap = (answer: (c: Call) => string | Promise<string>) => async (c: Call) => {
    if (!state.hold) return answer(c);
    state.held++;
    const stop = currentStopSignal();
    await new Promise<void>((done) => {
      if (stop?.aborted) done();
      stop?.addEventListener('abort', () => done(), { once: true });
      // a call outside any stop is let go once the hold is lifted, as a slow reply that comes in
      const lifted = setInterval(() => {
        if (state.hold) return;
        clearInterval(lifted);
        done();
      }, 5);
    });
    // a real connector marks a call its stop cut as the stop's
    if (stop?.aborted) throw stopCut(undefined, stop.reason);
    return answer(c);
  };
  return { state, wrap };
}

/** One PC on the deal `d1`, by its install id, writing its rounds to `shared`. */
export async function room(installId: string, shared: Mem, extra: object = {}) {
  const recs = { d1: [doc(1, 'Credit Agreement.pdf')] };
  const reply = (c: Call) => ({ items: itemsIn(c).map((it) => ({ id: it.tag, ...OK(c) })) });
  const s = setup(reply, recs, {
    shared, installId, timing, batch: 10, checklist: () => ({ broad: items, product: [], sector: [] }), ...extra,
  });
  opened.push(s.ai);
  const model = heldModel();
  s.svc.script = model.wrap(s.svc.script);
  return { ...s, model };
}

export type Room = Awaited<ReturnType<typeof room>>;

/** A deal's Q&A log at deal scale: `count` answered questions, written at once. */
export async function questions(repo: Repository, count: number) {
  const ids = Array.from({ length: count }, (_, i) => qid(i + 1));
  const writes = ids.map((id, i) => ({
    kind: 'question' as const, id, expectedRev: null,
    data: { id, dealId: 'd1', n: i + 1, text: `Question ${i + 1} on the loan`, response: 'As agreed.' },
  }));
  val(await repo.transaction({ writes, index: { dealId: 'd1', add: ids.map((id) => ({ kind: 'question', id })) } }));
}

const QUESTIONS = 2000;
export const STOPPED = { ok: false, error: { kind: 'failed', reason: 'stopped', message: 'The caller went away' } };
export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export const roundsBegun = (shared: Mem) => checkLines(shared).filter((l) => l.plan).map((l) => l.plan.id as string);
export const linesOf = (shared: Mem, key: string, round: string) =>
  checkLines(shared).filter((l) => l[key]?.round === round);
export const resultsIn = (shared: Mem, round: string) => checkLines(shared).filter((l) => l.item && l.round === round);

/** A deal of `QUESTIONS` answered questions with its first pass done, on one PC. */
export async function checkedDeal(shared: Mem, pc = 'office', extra: object = {}) {
  const a = await room(pc, shared, extra);
  await deal(a.repo);
  await questions(a.repo, QUESTIONS);
  val(await a.ai.firstPass('d1'));
  return a;
}

/** Counts the model calls made once `after.on` is set. */
export function countAfter(a: Room) {
  const after = { on: false, calls: 0 };
  const answer = a.svc.script;
  a.svc.script = async (c) => {
    if (after.on) after.calls += 1;
    return answer(c);
  };
  return after;
}

/** What a check is asked for. */
type CheckInput = Parameters<Room['ai']['checkAll']>[0];

/** Starts a check (deep by default) under `stop` whose third model call is held, and waits for it to be held. */
export async function heldCheck(a: Room, stop: AbortController, input: CheckInput = { dealId: 'd1', deep: true }) {
  let calls = 0;
  const answer = a.svc.script;
  a.svc.script = async (c) => {
    calls += 1;
    if (calls === 3) a.model.state.hold = true;
    return answer(c);
  };
  const check = withStopSignal(stop.signal, () => a.ai.checkAll(input));
  await vi.waitFor(() => expect(a.model.state.held).toBeGreaterThan(0));
  return check;
}
