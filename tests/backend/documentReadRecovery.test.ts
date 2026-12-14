// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { processDeadlines } from '../setup/processDeadlines';
import { documentJournal } from '../../src/backend/documentJournal';
import { familyViews } from '../../src/backend/familyRound';
import { Mem } from '../adapters/memRepo';
import { withEvidenceDocs } from './evidenceDocsKit';
import { ReportSweeps } from '../../src/backend/reportsKit';
import { documentReadState } from '../../src/backend/documentReadState';
import { control } from '../../src/control';
import { deal, doc, setup, val } from './aiKit';
import { finding, itemsIn, OK } from './reviewKit';

vi.setConfig(processDeadlines('hookTimeout'));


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

it.each([false, true])('retries an unsettled family read on the next watcher round (invented: %s)', async (invented) => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(start);
  const clock = () => new Date().toISOString();
  const journal = documentJournal({ shared: new Mem(), local: new Mem(), installId: 'office', clock });
  const words = ['one', 'two', 'three', 'four', 'five', 'six'];
  const records = ['Jan', 'Feb'].map((folder, index) =>
    doc(index + 1, 'Agreement.pdf', { folder, hash: folder, words }));
  for (const record of records) journal.append('d1', record);
  const view = familyViews();
  let readable = false;
  const wholeDocumentText = vi.fn(async () => readable ? { text: words.join(' '), pages: null } : null);
  const decisions = { families: invented ? [['D1', 'D999']] : [], comparisons: [] };
  const reply = JSON.stringify({ decisions });
  const fixture = setup(() => reply, { d1: records }, {
    clock, local: new Mem(), timing: { watch: control.timings.describeRest * 2 },
    docs: withEvidenceDocs({
      records: () => records, familyJournal: (id) => journal.read(id),
      attachedRoom: () => 'Attachments', wanted: async () => [],
      familyView: (id, state) => view(state ?? journal.read(id)),
      appendFamily: (id, line) => journal.appendFamily(id, line),
      wholeDocumentText, familyMarkup: async () => null,
    }),
  });
  try {
    await deal(fixture.repo);
    fixture.ai.watchDeals();
    await fixture.ai.settled();
    expect(wholeDocumentText).toHaveBeenCalledTimes(2);
    expect(view(journal.read('d1')).outcomes).toEqual([]);

    readable = true;
    await vi.advanceTimersByTimeAsync(control.timings.describeRest * 2 - 1);
    expect(wholeDocumentText).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await fixture.ai.settled();
    expect(wholeDocumentText).toHaveBeenCalledTimes(4);
    expect(view(journal.read('d1')).outcomes).toHaveLength(invented ? 0 : 1);
    if (invented) expect(await fixture.ai.callLog()).toContainEqual(expect.objectContaining({
      replies: [reply], errors: expect.arrayContaining([expect.stringContaining('Unknown family handle D999')]),
    }));
  } finally {
    await fixture.ai.close();
    vi.useRealTimers();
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
  const earlier = doc(1, 'Earlier.pdf', { summary: 'Earlier' });
  const arrival = doc(2, 'Arrival.docx');
  const recs = { d1: [earlier] };
  const fixture = setup((call) => ({ items: itemsIn(call).map(({ tag }) => ({ id: tag, ...OK(call) })) }), recs, {
    describes: true,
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

it('reconciles 2,000 description attempts with one snapshot and one minimum deadline per refresh', async () => {
  const attempt = { tries: 1, at };
  const records = Array.from({ length: 2_000 }, (_, index) => doc(index + 1, `Document ${index}.pdf`, index % 2
    ? { summary: 'Described' } : { undescribed: attempt }));
  const snapshot = vi.fn(() => records);
  const deadline = vi.fn();
  const enqueue = vi.fn();
  let now = start;
  const reads = documentReadState({
    records: snapshot, now: () => now, stopped: () => false, liveDeal: async () => true,
    describes: () => true, failed: (_id, record) => record.undescribed,
    held: () => false, enqueue, deadline, later: (run) => { void run(); },
  });
  for (const record of records) reads.admit('d1', [record.docId]);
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
