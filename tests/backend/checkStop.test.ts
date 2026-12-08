// @vitest-environment node
// #2009: a check of everything stops with the request that waits on it. The request ends at once with the stop's
// reason; its batch in flight ends and lets go of only this PC's claims; what was written stays; the round itself goes
// on, by this PC's watcher and by any other PC in it. A backend that is stopping ends its rounds' calls and waits.
import { createGate, type ModelGate } from '../../src/backend/modelGate';
import { stopCut } from '../../src/backend/stopCut';
import { afterEach, expect, it, vi } from 'vitest';
import { currentStopSignal, withStopSignal } from '../../src/backend/signInToken';
import { checkLines, deal, doc, itemsIn, Mem, OK, setup, Tearing, val, type Call } from './reviewKit';

const ITEMS = 120;
const items = Array.from({ length: ITEMS }, (_, i) => ({
  id: `c${i + 1}`, text: `Checklist point ${i + 1} on the loan`,
}));
const timing = { watch: 20, renew: 20, lapse: 1000 };
const opened: { close(): Promise<void> }[] = [];
afterEach(async () => { await Promise.all(opened.splice(0).map((ai) => ai.close())); });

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

async function room(installId: string, shared: Mem, extra: object = {}) {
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

const lines = (shared: Mem) => checkLines(shared);
const resultsBy = (shared: Mem, pc: string) => lines(shared).filter((l) => l.item && l.result && l.pc === pc).length;

it(`a stopped check of ${ITEMS} items ends at once, lets go of its claims and the round goes on`, async () => {
  const shared = new Mem();
  const a = await room('office', shared);
  await deal(a.repo);
  val(await a.ai.firstPass('d1'));
  const before = resultsBy(shared, 'office');
  const stop = new AbortController();
  let afterTwo = 0;
  const answer = a.svc.script;
  a.svc.script = async (c) => {
    afterTwo += 1;
    if (afterTwo === 3) a.model.state.hold = true;
    return answer(c);
  };
  const check = withStopSignal(stop.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  await vi.waitFor(() => expect(a.model.state.held).toBe(1));
  const written = resultsBy(shared, 'office');
  const claimed = lines(shared).filter((l) => l.claim).flatMap((l) => l.claim.keys);
  stop.abort(new Error('The caller went away'));
  const r = await check;
  expect(r).toEqual({ ok: false, error: { kind: 'failed', reason: 'stopped', message: 'The caller went away' } });
  // what the two answered batches wrote stays; the held batch let go of its claim; nobody left or wrote it off
  expect(written).toBeGreaterThan(before);
  expect(resultsBy(shared, 'office')).toBe(written);
  const log = lines(shared);
  const released = log.filter((l) => l.release).flatMap((l) => l.release.keys);
  expect(released).toEqual(expect.arrayContaining(claimed));
  expect(log.some((l) => l.left || l.abandoned)).toBe(false);
  // the round carries on in the background, outside the stopped request, and gets to its end
  a.model.state.hold = false;
  await vi.waitFor(() => expect(lines(shared).some((l) => l.done?.round)).toBe(true), { timeout: 5000 });
});

it('a second PC in the round still gets its result when the first PC\'s request stops', async () => {
  const shared = new Mem();
  const a = await room('office', shared);
  const b = await room('home', shared, { repo: a.repo });
  await deal(a.repo);
  val(await a.ai.firstPass('d1'));
  const stop = new AbortController();
  a.model.state.hold = true;
  const first = withStopSignal(stop.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  await vi.waitFor(() => expect(a.model.state.held).toBeGreaterThan(0));
  const second = b.ai.checkAll({ dealId: 'd1', deep: true });
  stop.abort(new Error('The caller went away'));
  expect((await first).ok).toBe(false);
  a.model.state.hold = false;
  const outcome = await second;
  const summary = val(outcome);
  expect(summary.itemsInRound).toBe(ITEMS);
});

it('a backend that is stopping ends a round\'s calls and waits, and starts no new round', async () => {
  const shared = new Mem();
  const stopping = new AbortController();
  const a = await room('office', shared, { stopping: stopping.signal });
  await deal(a.repo);
  val(await a.ai.firstPass('d1'));
  a.model.state.hold = true;
  const check = a.ai.checkAll({ dealId: 'd1', deep: true });
  await vi.waitFor(() => expect(a.model.state.held).toBeGreaterThan(0));
  stopping.abort(new Error('The host is stopping'));
  expect((await check).ok).toBe(false);
  await a.ai.settled();
  expect((await a.ai.checkAll({ dealId: 'd1', deep: true })).ok).toBe(false);
  // the batch in flight let go of its claim; no result was written for it
  const log = lines(shared);
  expect(log.filter((l) => l.release).length).toBe(log.filter((l) => l.claim).length);
});

/** The deal's check state while its round goes on: whether this PC is waiting to try its share again. */
async function retrying(a: Awaited<ReturnType<typeof room>>) {
  const state = val(await a.ai.checked('d1'));
  return state.checking?.retryUntil;
}

/** A stopped check whose third model call is held until the stop; `land` runs as the held call ends. */
async function stoppedMidShare(shared: Mem, land: (a: Awaited<ReturnType<typeof room>>) => void) {
  const a = await room('office', shared);
  await deal(a.repo);
  val(await a.ai.firstPass('d1'));
  const answer = a.svc.script;
  let calls = 0;
  let held = 0;
  a.svc.script = async (c) => {
    calls += 1;
    const stop = currentStopSignal();
    if (calls < 3 || !stop) return answer(c);
    held += 1;
    await new Promise<void>((done) => {
      if (stop.aborted) done();
      stop.addEventListener('abort', () => done(), { once: true });
    });
    land(a);
    return answer(c);
  };
  const stop = new AbortController();
  const check = withStopSignal(stop.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  await vi.waitFor(() => expect(held).toBe(1));
  stop.abort(new Error('The caller went away'));
  expect(await check).toMatchObject({ ok: false, error: { reason: 'stopped', message: 'The caller went away' } });
  return a;
}

it('keeps a share failure that lands as the stop fires: the share is tried again after its wait', async () => {
  const shared = new Tearing();
  // the reply comes in as the stop fires, and writing its result fails: a real failure, not the stop's
  const a = await stoppedMidShare(shared, () => { shared.tear = 0; });
  expect(await retrying(a)).toEqual(expect.any(String));
});

it('a share the stop cut is no failure: the round\'s watcher takes it up with no retry wait', async () => {
  const a = await stoppedMidShare(new Mem(), (held) => { held.model.state.hold = true; });
  expect(await retrying(a)).toBeUndefined();
});

it('keeps a share whose service is still busy as the stop fires: the share is tried again after its wait', async () => {
  // the service answers busy (an outage, not the stop's cut) just as the stop fires
  const busy = () => {
    throw Object.assign(new Error('The model service is busy (503): overloaded'), { code: 'unreachable' });
  };
  const a = await stoppedMidShare(new Mem(), busy);
  expect(await retrying(a)).toEqual(expect.any(String));
});

/** A shared folder whose write of a round's opening fails just as `stop` fires: a real failure, not the stop's. */
class FailsOpeningAtStop extends Mem {
  stop?: AbortController;
  append(n: string, t: string) {
    if (!this.stop || !t.includes('"opening"')) return super.append(n, t);
    this.stop.abort(new Error('The caller went away'));
    this.stop = undefined;
    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  }
}

it('keeps the failure of a check that lands as its stop fires, with what was said', async () => {
  const shared = new FailsOpeningAtStop();
  const a = await room('office', shared);
  await deal(a.repo);
  val(await a.ai.firstPass('d1'));
  const stop = new AbortController();
  shared.stop = stop;
  const r = await withStopSignal(stop.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  expect(stop.signal.aborted).toBe(true);
  expect(r).toMatchObject({ ok: false, error: { cause: expect.stringContaining('ENOSPC') } });
  expect(r.ok || r.error.kind !== 'failed' || r.error.reason !== 'stopped').toBe(true);
});

const STOPPED = { ok: false, error: { kind: 'failed', reason: 'stopped', message: 'The caller went away' } };

it('a stop ends a check waiting for its turn in the deal\'s lane; the work ahead runs on', async () => {
  const shared = new Mem();
  const a = await room('office', shared);
  await deal(a.repo);
  val(await a.ai.firstPass('d1'));
  a.model.state.hold = true;
  // a check outside any stop holds the lane with its share
  const ahead = a.ai.checkAll({ dealId: 'd1', deep: true });
  await vi.waitFor(() => expect(a.model.state.held).toBe(1));
  const stop = new AbortController();
  const queued = withStopSignal(stop.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  stop.abort(new Error('The caller went away'));
  const later = new Promise((resolve) => setTimeout(() => resolve('waiting'), 500));
  expect(await Promise.race([queued, later])).toEqual(STOPPED);
  // the share ahead was not interrupted: it is still held, and finishes once let go
  expect(a.model.state.held).toBe(1);
  a.model.state.hold = false;
  expect((await ahead).ok).toBe(true);
});

it('a stop ends a check waiting behind another PC\'s round of another kind; it no longer waits', async () => {
  const shared = new Mem();
  const a = await room('office', shared);
  const b = await room('home', shared, { repo: a.repo });
  await deal(a.repo);
  val(await a.ai.firstPass('d1'));
  b.model.state.hold = true;
  const quick = b.ai.checkAll({ dealId: 'd1', deep: false });
  await vi.waitFor(() => expect(b.model.state.held).toBeGreaterThan(0));
  const stop = new AbortController();
  const deep = withStopSignal(stop.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  const waitingFor = async () => val(await a.ai.checked('d1')).checking?.waitingFor;
  await vi.waitFor(async () => expect(await waitingFor()).toBeDefined());
  stop.abort(new Error('The caller went away'));
  expect(await deep).toEqual(STOPPED);
  expect(val(await a.ai.checked('d1')).checking).toBeUndefined();
  b.model.state.hold = false;
  await quick;
});

it('stop host ends a share waiting for model capacity while a busy reply holds starts back', async () => {
  const stopping = new AbortController();
  const shared = createGate({ max: () => 4 });
  let waiting = 0;
  const gate: ModelGate = {
    acquire: (stop) => {
      waiting += 1;
      return shared.acquire(stop);
    },
    throttled: (after) => shared.throttled(after),
    limit: () => shared.limit(),
  };
  const a = await room('office', new Mem(), { stopping: stopping.signal, gate });
  await deal(a.repo);
  // a busy reply holds every new start back for the longest wait the service may name
  shared.throttled(60_000);
  const check = a.ai.checkAll({ dealId: 'd1' });
  await vi.waitFor(() => expect(waiting).toBeGreaterThan(0));
  stopping.abort(new Error('The host is stopping'));
  expect((await check).ok).toBe(false);
  const drained = a.ai.settled().then(() => true);
  const late = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000));
  expect(await Promise.race([drained, late])).toBe(true);
});
