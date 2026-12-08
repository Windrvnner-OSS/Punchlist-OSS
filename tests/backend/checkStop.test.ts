// @vitest-environment node
// #2009: a check of everything stops with the request that waits on it. The request ends at once with the stop's
// reason; its batch in flight ends and lets go of only this PC's claims; what was written stays; the round the check
// began ends with it (checkLeave.test.ts), and any other PC in it goes on. A backend that is stopping ends its rounds'
// calls and waits.
import { createGate, type ModelGate } from '../../src/backend/modelGate';
import { afterEach, expect, it, vi } from 'vitest';
import { currentStopSignal, withStopSignal } from '../../src/backend/signInToken';
import { checkLines, deal, Mem, Tearing, val } from './reviewKit';
import { closeRooms, ITEMS, room } from './checkStopKit';

afterEach(closeRooms);

const lines = (shared: Mem) => checkLines(shared);
const resultsBy = (shared: Mem, pc: string) => lines(shared).filter((l) => l.item && l.result && l.pc === pc).length;

it(`a stopped check of ${ITEMS} items ends at once, lets go of its claims and keeps what it wrote`, async () => {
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
  // what the two answered batches wrote stays; the held batch let go of its claim; the round the check began ended
  a.model.state.hold = false;
  expect(written).toBeGreaterThan(before);
  expect(resultsBy(shared, 'office')).toBe(written);
  const log = lines(shared);
  const released = log.filter((l) => l.release).flatMap((l) => l.release.keys);
  expect(released).toEqual(expect.arrayContaining(claimed));
  expect(log.filter((l) => l.abandoned)).toHaveLength(1);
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

/** A stopped check whose third model call is held until the stop; `land` runs as the held call ends: its result. */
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
  return check;
}

/** A failed check that keeps what its share's own failure said, rather than ending as its stop. */
const failedWith = (said: string) => ({ ok: false, error: { kind: 'failed', cause: expect.stringContaining(said) } });

it('keeps a share failure that lands as the stop fires: the check that left its round says what failed', async () => {
  const shared = new Tearing();
  // the reply comes in as the stop fires, and writing its result fails: a real failure, not the stop's
  const r = await stoppedMidShare(shared, () => { shared.tear = 0; });
  expect(r).toMatchObject(failedWith('ENOSPC'));
  expect(r).not.toMatchObject({ error: { reason: 'stopped' } });
});

it('a share the stop cut is no failure: the check ends as its stop', async () => {
  const r = await stoppedMidShare(new Mem(), (held) => { held.model.state.hold = true; });
  expect(r).toEqual({ ok: false, error: { kind: 'failed', reason: 'stopped', message: 'The caller went away' } });
});

it('keeps a share whose service is still busy as the stop fires: the check says the service was busy', async () => {
  // the service answers busy (an outage, not the stop's cut) just as the stop fires
  const busy = () => {
    throw Object.assign(new Error('The model service is busy (503): overloaded'), { code: 'unreachable' });
  };
  const r = await stoppedMidShare(new Mem(), busy);
  expect(r).toMatchObject(failedWith('busy (503): overloaded'));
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

it('a share that failed well before the stop: the check ends as its stop, and keeps what the failure said', async () => {
  const a = await room('office', new Mem());
  await deal(a.repo);
  val(await a.ai.firstPass('d1'));
  const answer = a.svc.script;
  let calls = 0;
  // from its third call on, the service is busy (an outage) under the check: its share fails and waits to be retried
  a.svc.script = async (c) => {
    calls += 1;
    if (calls < 3 || !currentStopSignal()) return answer(c);
    throw Object.assign(new Error('The model service is busy (503): overloaded'), { code: 'unreachable' });
  };
  const stop = new AbortController();
  const check = withStopSignal(stop.signal, () => a.ai.checkAll({ dealId: 'd1', deep: true }));
  await vi.waitFor(async () => expect(val(await a.ai.checked('d1')).checking?.retryUntil).toEqual(expect.any(String)));
  stop.abort(new Error('The caller went away'));
  expect(await check).toEqual({
    ok: false,
    error: {
      kind: 'failed', reason: 'stopped', message: 'The caller went away', cause: expect.stringContaining('busy (503)'),
    },
  });
});
