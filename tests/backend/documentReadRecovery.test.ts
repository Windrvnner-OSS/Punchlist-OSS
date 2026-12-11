// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { ReportSweeps } from '../../src/backend/reportsKit';
import { documentReadState } from '../../src/backend/documentReadState';
import type { DocRecord } from '../../src/backend/documents';
import { control } from '../../src/control';
import { deferred } from '../fixtures/deferred';
import { deal, doc, setup, val } from './aiKit';
import { clock } from './docsKit';
import { shownIn } from './relationReadFixture';
import { finding, itemsIn, OK } from './reviewKit';

vi.setConfig(processDeadlines('hookTimeout'));

const isRelation = (prompt: string) => prompt.startsWith('Judge document relations.');

const start = Date.parse('2026-01-01T00:00:00Z');
const at = new Date(start).toISOString();

it('a frozen injected clock never spins or dispatches on an early native wake', async () => {
  vi.useFakeTimers();
  let now = start;
  const readDue = vi.fn();
  const sweeps = new ReportSweeps({
    later: (work) => { void work(); },
    sweep: async () => {},
    unreachable: () => false,
    retryEvery: () => 1000,
    now: () => now,
    readDue,
  });
  try {
    sweeps.setReadDeadline('d1', start + 100);
    sweeps.setReadDeadline('d1', start + 100);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(readDue).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    now = start + 100;
    sweeps.setReadDeadline('d1', now);
    expect(readDue).toHaveBeenCalledTimes(1);
    sweeps.setReadDeadline('d1', now + 100);
    sweeps.forget('d1');
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    sweeps.close();
    vi.useRealTimers();
  }
});

it('rebuilds a waiting non-PDF description on startup and retries it without a report', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(start);
  const subject = doc(1, 'Agreement.docx', { undescribed: { tries: 1, at } });
  const fixture = setup(() => ({ items: [] }), { d1: [subject] }, {
    describes: true, clock: () => new Date().toISOString(),
  });
  try {
    await deal(fixture.repo);
    fixture.ai.watchDeals();
    await fixture.ai.settled();
    await vi.advanceTimersByTimeAsync(control.timings.describeRest - 1);
    expect(fixture.describeCalls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await fixture.ai.settled();
    expect(fixture.describeCalls).toHaveLength(1);
    expect(fixture.recs.d1[0].summary).toBe('This is Agreement.docx.');
  } finally {
    await fixture.ai.close();
    vi.useRealTimers();
  }
});

it.each([false, true])('retries a failed unresolved comparison at its deadline (arrival during wait: %s)', async (
  arrivesDuringWait,
) => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date(clock()));
  const proposal = { same: [], comparison: { revised: null, original: null }, reason: 'Kept evidence' };
  const subject = doc(1, 'Comparison.pdf', { summary: 'Comparison', relations: proposal });
  const early = doc(2, 'Earlier draft.pdf');
  const arrival = doc(3, 'New draft.pdf');
  const late = doc(4, 'Later draft.pdf');
  const mark = [subject.docId, early.docId];
  const recs = { d1: [{ ...subject, relationRound: mark }, early, arrival] };
  const fixture = setup((_call, attempt) => {
    if (attempt === 1) throw Object.assign(new Error('Provider refused'), { status: 400 });
    return proposal;
  }, recs, { describes: true, relate: true, clock: () => new Date().toISOString() });
  try {
    await deal(fixture.repo);
    fixture.ai.describeSoon('d1', [subject.docId]);
    await fixture.ai.described('d1');
    expect(recs.d1[0]).toMatchObject({ relations: proposal, relationRound: mark, relationAttempt: { tries: 1 } });
    if (arrivesDuringWait) {
      recs.d1.push(late);
      fixture.ai.describeSoon('d1', [subject.docId]);
      await fixture.ai.described('d1');
    }
    await vi.advanceTimersByTimeAsync(control.timings.describeRest - 1);
    expect(fixture.calls.filter(({ prompt }) => isRelation(prompt))).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await fixture.ai.settled();
    const reads = fixture.calls.filter(({ prompt }) => isRelation(prompt));
    expect(reads).toHaveLength(2);
    expect(shownIn(reads[1].prompt)).toContain(arrival.docId);
    if (arrivesDuringWait) expect(shownIn(reads[1].prompt)).toContain(late.docId);
    expect(recs.d1[0].relationAttempt).toBeUndefined();
    expect(recs.d1[0].relationRound).toEqual(recs.d1.map(({ docId }) => docId).sort());
  } finally {
    await fixture.ai.close();
    vi.useRealTimers();
  }
});

it('probes an exhausted comparison once per later eligible round without renewing its budget', async () => {
  const proposal = { same: [], comparison: { revised: null, original: null }, reason: 'Kept evidence' };
  const subject = doc(1, 'Comparison.pdf', {
    summary: 'Comparison', relations: proposal, relationAttempt: { tries: control.limits.describeTries, at: clock() },
  });
  const removed = doc(2, 'Removed.pdf');
  const arrival = doc(3, 'New evidence.pdf');
  const mark = [subject.docId, removed.docId];
  const recs = { d1: [{ ...subject, relationRound: mark }] as DocRecord[] };
  const entered = deferred<void>();
  const finish = deferred<void>();
  const fixture = setup(() => proposal, recs, { describes: true, relate: true });
  fixture.svc.script = async (call) => {
    if (!isRelation(call.prompt)) return JSON.stringify({ reports: [], unsure: [] });
    entered.resolve();
    await finish.promise;
    throw Object.assign(new Error('Provider refused'), { status: 400 });
  };
  const trigger = () => fixture.ai.describeSoon('d1', [subject.docId]);
  try {
    await deal(fixture.repo);
    trigger();
    await fixture.ai.described('d1');
    expect(recs.d1[0].relationAttempt).toEqual(subject.relationAttempt);

    recs.d1.push(arrival);
    trigger();
    await entered.promise;
    trigger();
    trigger();
    finish.resolve();
    await fixture.ai.described('d1');
    expect(recs.d1[0]).toMatchObject({
      relations: proposal, relationRound: mark, relationAttempt: { tries: control.limits.describeTries },
    });

    let probes = 0;
    fixture.svc.script = (call) => {
      if (isRelation(call.prompt)) probes++;
      return JSON.stringify(proposal);
    };
    trigger();
    await fixture.ai.described('d1');
    expect(probes).toBe(1);
    expect(recs.d1[0].relationAttempt).toBeUndefined();
    expect(recs.d1[0].relationRound).toEqual([subject.docId, arrival.docId].sort());
    trigger();
    await fixture.ai.described('d1');
    expect(probes).toBe(1);
  } finally {
    finish.resolve();
    await fixture.ai.close();
  }
});

it('drops the startup deadline after peer success and on peer deletion with stale documents', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(start);
  const subject = doc(1, 'Agreement.docx', { undescribed: { tries: 1, at } });
  const recs = { d1: [subject], d2: [{ ...subject }] };
  const fixture = setup(() => ({ items: [] }), recs, { describes: true, clock: () => new Date().toISOString() });
  try {
    await deal(fixture.repo);
    await deal(fixture.repo, 'd2');
    fixture.ai.watchDeals();
    await fixture.ai.settled();
    const withBothRetries = vi.getTimerCount();
    expect(withBothRetries).toBe(4); // Two pre-existing watcher intervals and two read deadlines.
    recs.d1[0].summary = 'Peer description';
    fixture.repo.peer.deleteDeal('d2', { by: 'peer', from: 'Other PC', at });
    await vi.advanceTimersByTimeAsync(control.timings.roundWatch);
    await fixture.ai.settled();
    expect(vi.getTimerCount()).toBe(withBothRetries - 2);
    await vi.advanceTimersByTimeAsync(control.timings.describeRest);
    await fixture.ai.settled();
    expect(fixture.describeCalls).toHaveLength(0);
    expect(recs.d2[0].undescribed?.tries).toBe(1);
  } finally {
    await fixture.ai.close();
    vi.useRealTimers();
  }
});

it('reconciles a no-progress stamp on the watcher tick even after being out of touch', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let now = start;
  let present = false;
  let online = false;
  let loads = 0;
  const subject = doc(1, 'Agreement.docx');
  const fixture = setup(() => ({ items: [] }), { d1: [subject] }, {
    describes: true,
    clock: () => new Date(now).toISOString(),
    inTouch: async () => online,
    wanted: async () => {
      loads++;
      return present ? [{ docId: subject.docId, name: subject.name, read: () => new Uint8Array([1]) }] : [];
    },
  });
  try {
    await deal(fixture.repo);
    fixture.ai.watchDeals();
    await fixture.ai.settled();
    fixture.ai.describeSoon('d1', [subject.docId]);
    await fixture.ai.described('d1');
    expect(loads).toBe(1);
    expect(fixture.recs.d1[0].undescribed).toBeUndefined();
    fixture.ai.describeSoon('d1', [subject.docId]);
    await fixture.ai.described('d1');
    expect(loads).toBe(1);

    now += control.timings.roundLapse;
    online = true;
    present = true;
    await vi.advanceTimersByTimeAsync(control.timings.roundWatch);
    await fixture.ai.settled();
    expect(loads).toBe(2);
    expect(fixture.describeCalls).toHaveLength(1);
  } finally {
    await fixture.ai.close();
    vi.useRealTimers();
  }
});

it.each(['structured', 'empty'])('recovers an attached-arrival miss after an %s reply', async (reply) => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(start);
  const earlier = doc(1, 'Earlier.pdf', { summary: 'Earlier', relations: { same: [], reason: 'Earlier read' } });
  const arrival = doc(2, 'Arrival.docx');
  const recs = { d1: [earlier] };
  const fixture = setup((call) => isRelation(call.prompt) ? { same: [], comparison: null, reason: 'Independent' }
    : { items: itemsIn(call).map(({ tag }) => ({ id: tag, ...OK(call) })) }, recs, {
    describes: true, relate: true,
    clock: () => new Date().toISOString(),
    checklist: () => ({ broad: [{ id: 'b1', text: 'The agreement is available.' }], product: [], sector: [] }),
    affects: () => reply === 'empty' ? '' : { descriptions: [], affected: [] },
  });
  try {
    await deal(fixture.repo);
    val(await fixture.ai.firstPass('d1'));
    await fixture.ai.settled();
    await finding(fixture.repo, 'f_1', 'An earlier finding');
    recs.d1.push(arrival);
    val(await fixture.ai.firstPass('d1'));
    await fixture.ai.settled();
    expect(fixture.affectCalls.map(({ files }) => files?.length)).toContain(1);
    expect(recs.d1[1].undescribed?.tries).toBe(1);
    await vi.advanceTimersByTimeAsync(control.timings.describeRest - 1);
    expect(fixture.describeCalls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await fixture.ai.settled();
    expect(fixture.describeCalls).toHaveLength(1);
    expect(recs.d1[1].summary).toBe('This is Arrival.docx.');
  } finally {
    await fixture.ai.close();
    vi.useRealTimers();
  }
});

it('admits new comparison evidence after a successful unresolved read without waiting for a watcher tick', async () => {
  const proposal = { same: [], comparison: { revised: null, original: null }, reason: 'Still unresolved' };
  const subject = doc(1, 'Comparison.pdf', { summary: 'Comparison', relations: proposal });
  const recs = { d1: [subject, doc(2, 'First draft.pdf')] };
  const fixture = setup(() => proposal, recs, { describes: true, relate: true });
  try {
    await deal(fixture.repo);
    fixture.ai.describeSoon('d1', [subject.docId]);
    await fixture.ai.described('d1');
    expect(recs.d1[0].relationRound).toHaveLength(2);

    recs.d1.push(doc(3, 'Second draft.pdf'));
    fixture.ai.describeSoon('d1', [subject.docId]);
    await fixture.ai.described('d1');
    expect(fixture.calls.filter(({ prompt }) => isRelation(prompt))).toHaveLength(2);
    expect(recs.d1[0].relationRound).toHaveLength(3);
  } finally {
    await fixture.ai.close();
  }
});

it('reconciles 2,000 mixed-stage attempts with one snapshot and one minimum deadline per refresh', async () => {
  const attempt = { tries: 1, at };
  const records = Array.from({ length: 2_000 }, (_, index) => doc(index + 1, `Document ${index}.pdf`, index % 2
    ? { summary: 'Described', relationAttempt: attempt } : { undescribed: attempt }));
  const snapshot = vi.fn(() => records);
  const deadline = vi.fn();
  const enqueue = vi.fn();
  let now = start;
  const reads = documentReadState({
    records: snapshot, now: () => now, stopped: () => false, liveDeal: async () => true,
    describes: () => true, relates: () => true, failed: (_id, record) => record.undescribed,
    held: () => false, enqueue, deadline, changed: () => {}, later: (run) => { void run(); },
  });
  for (const record of records) reads.admit('d1', [record.docId], [record.docId], false);
  await reads.queued('d1');
  expect(snapshot).toHaveBeenCalledTimes(1);
  expect(deadline.mock.calls).toEqual([['d1', start + control.timings.describeRest]]);
  expect(enqueue).not.toHaveBeenCalled();
  now += control.timings.describeRest;
  reads.request('d1');
  await reads.queued('d1');
  expect(snapshot).toHaveBeenCalledTimes(2);
  expect(enqueue).toHaveBeenCalledExactlyOnceWith('d1', {
    descriptions: records.filter((_, index) => index % 2 === 0).map(({ docId }) => docId),
    relations: records.filter((_, index) => index % 2 === 1).map(({ docId }) => docId),
    probes: new Set(),
  });
});

it('does not read stale documents after a deadline discovers peer deletion before the watcher', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(start);
  const subject = doc(1, 'Agreement.docx', { undescribed: { tries: 1, at: new Date(start - 1000).toISOString() } });
  const fixture = setup(() => ({ items: [] }), { d1: [subject] }, {
    describes: true, clock: () => new Date().toISOString(), timing: { watch: 120_000 },
  });
  try {
    await deal(fixture.repo);
    fixture.ai.watchDeals();
    await fixture.ai.settled();
    await vi.advanceTimersByTimeAsync(control.timings.describeRest - 1001);
    fixture.repo.peer.deleteDeal('d1', { by: 'peer', from: 'Other PC', at: '2026-12-01T00:00:00Z' });
    await vi.advanceTimersByTimeAsync(1);
    await fixture.ai.settled();
    expect(fixture.describeCalls).toHaveLength(0);
    fixture.ai.describeSoon('d1', [subject.docId]);
    await fixture.ai.described('d1');
    expect(fixture.describeCalls).toHaveLength(0);
  } finally {
    await fixture.ai.close();
    vi.useRealTimers();
  }
});

it('keeps eligible comparison evidence admitted during an unresolved read', async () => {
  const proposal = { same: [], comparison: { revised: null, original: null }, reason: 'Still unresolved' };
  const subject = doc(1, 'Comparison.pdf', { summary: 'Comparison', relations: proposal });
  const recs = { d1: [subject, doc(2, 'First draft.pdf')] };
  const entered = deferred<void>();
  const finish = deferred<void>();
  let reads = 0;
  const fixture = setup(() => proposal, recs, { describes: true, relate: true });
  fixture.svc.script = async ({ prompt }) => {
    if (!isRelation(prompt)) return JSON.stringify({ reports: [], unsure: [] });
    if (++reads === 1) {
      entered.resolve();
      await finish.promise;
    }
    return JSON.stringify(proposal);
  };
  try {
    await deal(fixture.repo);
    fixture.ai.describeSoon('d1', [subject.docId]);
    await entered.promise;
    recs.d1.push(doc(3, 'Second draft.pdf'));
    fixture.ai.describeSoon('d1', [subject.docId]);
    await Promise.resolve();
    finish.resolve();
    await fixture.ai.described('d1');
    expect(reads).toBe(2);
    expect(recs.d1[0].relationRound).toHaveLength(3);
  } finally {
    finish.resolve();
    await fixture.ai.close();
  }
});
