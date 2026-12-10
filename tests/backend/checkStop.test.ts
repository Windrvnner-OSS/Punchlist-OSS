// @vitest-environment node
// #2009: a check of everything stops with the request that waits on it. The request ends at once with the stop's
// reason; its batch in flight ends and lets go of only this PC's claims; what was written stays; the round itself goes
// on, by this PC's watcher and by any other PC in it. A backend that is stopping ends its rounds' calls and waits.
import { createGate, type ModelGate } from '../../src/backend/modelGate';
import { stopCut } from '../../src/backend/stopCut';
import { afterEach, expect, it, vi } from 'vitest';
import { currentStopSignal, withStopSignal } from '../../src/backend/signInToken';
import { errorNotesTo } from '../../src/backend/errorNotesToLog';
import { installErrorNotes } from '../../src/ports/errorNotes';
import { MemoryFailures } from '../adapters/failures';
import { checkLines, deal, doc, itemsIn, Mem, OK, setup, val, type Call } from './reviewKit';
import { publishExclusiveBytes, WriterFlushes } from '../../src/backend/publishedBytes';
import { processTimeout } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

const ITEMS = 120;
const items = Array.from({ length: ITEMS }, (_, i) => ({
  id: `c${i + 1}`, text: `Checklist point ${i + 1} on the loan`,
}));
const timing = { watch: 20, renew: 20, lapse: 1000 };
const opened: { close(): Promise<void> }[] = [];
afterEach(async () => {
  installErrorNotes(undefined);
  try {
    await Promise.all(opened.splice(0).map((ai) => ai.close()));
  } finally {
    vi.useRealTimers();
  }
});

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

it(`a stopped check of ${ITEMS} items ends its round: calls end, claims are let go, this PC leaves`, async () => {
  vi.useFakeTimers();
  const shared = new Mem();
  const a = await room('office', shared);
  await deal(a.repo);
  val(await a.ai.firstPass('d1'));
  const before = resultsBy(shared, 'office');
  const doneBefore = lines(shared).filter((l) => l.done?.round).length;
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
  // what the answered batches wrote stays; the held batch let go of its claim; this PC left and wrote the round off
  expect(written).toBeGreaterThan(before);
  expect(resultsBy(shared, 'office')).toBe(written);
  await vi.waitFor(() => expect(lines(shared).some((l) => l.abandoned)).toBe(true));
  await vi.waitFor(() => {
    const log = lines(shared);
    const released = log.filter((l) => l.release).flatMap((l) => l.release.keys);
    expect(released).toEqual(expect.arrayContaining(claimed));
    expect(log.filter((l) => l.left).length).toBe(1);
  });
  // nothing carries on: no watcher, no further model call, however long the watch period passes
  const calls = afterTwo;
  a.model.state.hold = false;
  await vi.advanceTimersByTimeAsync(timing.watch * 10);
  expect(afterTwo).toBe(calls);
  expect(lines(shared).filter((l) => l.done?.round).length).toBe(doneBefore);
  expect(resultsBy(shared, 'office')).toBe(written);
  // a member line never follows this PC's `left`, however long the watcher runs on
  const after = lines(shared);
  const leftAt = after.findIndex((l) => l.left);
  expect(after.slice(leftAt).some((l) => l.member && l.pc === 'office')).toBe(false);
});

it('stopping one of two commands waiting on a round ends only that command; stopping both ends the round', async () => {
  const shared = new Mem();
  const a = await room('office', shared);
  await deal(a.repo);
  val(await a.ai.firstPass('d1'));
  a.model.state.hold = true;
  const [one, two] = [new AbortController(), new AbortController()];
  const first = withStopSignal(one.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  await vi.waitFor(() => expect(a.model.state.held).toBe(1));
  const second = withStopSignal(two.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  await new Promise((resolve) => setTimeout(resolve, timing.watch * 3));
  one.abort(new Error('one went away'));
  expect(await first).toMatchObject({ ok: false, error: { reason: 'stopped', message: 'one went away' } });
  // the round is still wanted by the second command: still held, not left
  expect(lines(shared).some((l) => l.left || l.abandoned)).toBe(false);
  two.abort(new Error('two went away'));
  expect(await second).toMatchObject({ ok: false, error: { reason: 'stopped', message: 'two went away' } });
  await vi.waitFor(() => expect(lines(shared).some((l) => l.abandoned)).toBe(true));
});

it('a stopped check whose round another PC works leaves it to that PC, which finishes it', async () => {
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
  await new Promise((resolve) => setTimeout(resolve, timing.watch * 3));
  stop.abort(new Error('The caller went away'));
  expect((await first).ok).toBe(false);
  a.model.state.hold = false;
  expect(val(await second).itemsInRound).toBe(ITEMS);
  expect(lines(shared).some((l) => l.abandoned)).toBe(false);
});

it('a round the app owns (a check with no caller to stop) is not ended by a command that joined it', async () => {
  const shared = new Mem();
  const a = await room('office', shared);
  await deal(a.repo);
  val(await a.ai.firstPass('d1'));
  a.model.state.hold = true;
  const owned = a.ai.checkAll({ dealId: 'd1', deep: true });
  await vi.waitFor(() => expect(a.model.state.held).toBe(1));
  const stop = new AbortController();
  const joined = withStopSignal(stop.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  await new Promise((resolve) => setTimeout(resolve, timing.watch * 3));
  stop.abort(new Error('The caller went away'));
  expect((await joined).ok).toBe(false);
  expect(lines(shared).some((l) => l.left || l.abandoned)).toBe(false);
  a.model.state.hold = false;
  expect((await owned).ok).toBe(true);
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
  // the host stopping is no caller's stop: the round is not written off, so it can be taken up again
  expect(log.some((l) => l.abandoned)).toBe(false);
});

/** A stopped check whose third model call is held until the stop; `land` runs as the held call ends. */
async function stoppedMidShare(shared: Mem, land: (a: Awaited<ReturnType<typeof room>>) => void) {
  const failures = new MemoryFailures();
  installErrorNotes(errorNotesTo(failures));         // as the runtime does: an ignored error goes to the failure log
  const a = await room('office', shared, { failures });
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
  await a.ai.settled();
  return { a, failures: failures.lines };
}

it('keeps the failure of a write that lands as the stop fires, with what was said', async () => {
  const shared = new RefusesNextPlacement();
  // the reply comes in as the stop fires and the next write fails: the batch writes nothing more for the round, so
  // the write that fails is the one that lets go of its claim, or the one that says this PC left
  const { failures } = await stoppedMidShare(shared, () => { shared.refuse = true; });
  expect(failures).toHaveLength(1);
  expect(failures[0].what).toMatch(/^(releasing a check claim \(round .+\)|leaving a check round)$/);
  expect(failures[0].cause).toContain('ENOSPC');
});

it('a share the stop cut is no failure: nothing is kept and no retry is set up', async () => {
  const { failures } = await stoppedMidShare(new Mem(), (held) => { held.model.state.hold = true; });
  expect(failures).toEqual([]);
});

it('keeps a share whose service is still busy as the stop fires, with what the service said', async () => {
  // the service answers busy (an outage, not the stop's cut) just as the stop fires
  const busy = () => {
    throw Object.assign(new Error('The model service is busy (503): overloaded'), { code: 'unreachable' });
  };
  const { failures } = await stoppedMidShare(new Mem(), busy);
  expect(failures.map((line) => line.what)).toEqual(['a check share that failed as its command was stopped']);
  expect(failures[0].cause).toContain('overloaded');
});

function refusePlacement(name: string, bytes: Uint8Array): void {
  // Produce the same pre-placement evidence as the real team folder writer.
  publishExclusiveBytes('.', name, bytes, () => {
    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  }, undefined, new WriterFlushes());
}

class RefusesNextPlacement extends Mem {
  refuse = false;

  publishExclusiveBytes(name: string, bytes: Uint8Array) {
    if (!this.refuse) return super.publishExclusiveBytes(name, bytes);
    this.refuse = false;
    refusePlacement(name, bytes);
  }
}

/** A shared folder whose write of a round's opening fails just as `stop` fires: a real failure, not the stop's. */
class FailsOpeningAtStop extends Mem {
  stop?: AbortController;

  publishExclusiveBytes(name: string, bytes: Uint8Array) {
    if (!this.stop || !Buffer.from(bytes).includes(Buffer.from('"opening"'))) {
      return super.publishExclusiveBytes(name, bytes);
    }
    this.stop.abort(new Error('The caller went away'));
    this.stop = undefined;
    refusePlacement(name, bytes);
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
  vi.useFakeTimers();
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
  // the stopped check withdraws the check it asked for, so no PC runs it later
  const wanted = lines(shared).filter((l) => l.wanted).map((l) => l.wanted.id);
  expect(wanted).toHaveLength(1);
  expect(lines(shared).filter((l) => l.unwanted).map((l) => l.unwanted.id)).toEqual(wanted);
  b.model.state.hold = false;
  await vi.advanceTimersByTimeAsync(timing.watch * 10);
  await quick;
  // nothing runs the withdrawn check once the round it waited behind ends
  await vi.advanceTimersByTimeAsync(timing.watch * 10);
  expect(lines(shared).filter((l) => l.plan && l.plan.kind === 'deep')).toHaveLength(0);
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

it('a stopped check waiting behind a first pass leaves the first pass running', async () => {
  const shared = new Mem();
  const a = await room('office', shared);
  await deal(a.repo);
  a.model.state.hold = true;
  const pass = a.ai.firstPass('d1');
  await vi.waitFor(() => expect(a.model.state.held).toBeGreaterThan(0));
  const stop = new AbortController();
  const waiting = withStopSignal(stop.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  await new Promise((resolve) => setTimeout(resolve, timing.watch * 3));
  stop.abort(new Error('The caller went away'));
  expect(await waiting).toEqual(STOPPED);
  expect(lines(shared).some((l) => l.left || l.abandoned)).toBe(false);
  a.model.state.hold = false;
  expect((await pass).ok).toBe(true);
});

/** A shared folder that stops the request just as the round's plan is written: before anyone is in the round. */
class StopsAtPlan extends Mem {
  stop?: AbortController;
  append(n: string, t: string) {
    const written = super.append(n, t);
    if (this.stop && t.includes('"plan"')) {
      this.stop.abort(new Error('The caller went away'));
      this.stop = undefined;
    }
    return written;
  }
}

it('a stop between a round\'s plan and its first member writes the round off, not left open', async () => {
  const shared = new StopsAtPlan();
  const a = await room('office', shared);
  await deal(a.repo);
  val(await a.ai.firstPass('d1'));
  const stop = new AbortController();
  shared.stop = stop;
  const r = await withStopSignal(stop.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  expect(r).toMatchObject({ ok: false, error: { reason: 'stopped' } });
  const plans = lines(shared).filter((l) => l.plan && l.plan.kind === 'deep').map((l) => l.plan.id);
  expect(plans).toHaveLength(1);
  expect(lines(shared).filter((l) => l.abandoned).map((l) => l.abandoned.round)).toContain(plans[0]);
  expect(lines(shared).some((l) => l.member && l.member.round === plans[0])).toBe(false);
});

it('the host stopping while a command waits on a round does not write the round off', async () => {
  vi.useFakeTimers();
  const shared = new Mem();
  const stopping = new AbortController();
  const a = await room('office', shared, { stopping: stopping.signal });
  await deal(a.repo);
  val(await a.ai.firstPass('d1'));
  a.model.state.hold = true;
  const caller = new AbortController();
  const check = withStopSignal(caller.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  await vi.waitFor(() => expect(a.model.state.held).toBeGreaterThan(0));
  stopping.abort(new Error('The host is stopping'));
  expect((await check).ok).toBe(false);
  await a.ai.settled();
  await vi.advanceTimersByTimeAsync(timing.watch * 5);
  expect(lines(shared).some((l) => l.abandoned)).toBe(false);
});

/** A shared folder whose first write that writes a round off fails: the one thing a leave needs after `left`. */
class FailsToWriteOff extends Mem {
  failed = 0;
  append(n: string, t: string) {
    if (this.failed === 0 && t.includes('"abandoned"')) {
      this.failed = 1;
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    }
    return super.append(n, t);
  }
}

it('a round whose write-off failed is not taken up again by this PC\'s watcher', async () => {
  vi.useFakeTimers();
  const shared = new FailsToWriteOff();
  const a = await room('office', shared);
  await deal(a.repo);
  val(await a.ai.firstPass('d1'));
  a.ai.watchDeals();
  a.model.state.hold = true;
  const stop = new AbortController();
  const check = withStopSignal(stop.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  await vi.waitFor(() => expect(a.model.state.held).toBeGreaterThan(0));
  stop.abort(new Error('The caller went away'));
  expect((await check).ok).toBe(false);
  await vi.waitFor(() => expect(shared.failed).toBe(1));
  const held = a.model.state.held;
  a.model.state.hold = false;
  await vi.advanceTimersByTimeAsync(timing.watch * 15);
  expect(a.model.state.held).toBe(held);
  expect(lines(shared).filter((l) => l.done?.round).length).toBe(1);
});
