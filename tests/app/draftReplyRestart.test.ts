import { expectOk } from '../expectOk';
import { AsyncLocalStorage } from 'node:async_hooks';
import { expect, it, vi } from 'vitest';
import { runDraftAll } from '../../src/app/actions/draftAll';
import { SetResponse } from '../../src/app/commands/questions';
import type { Store } from '../../src/app/store';
import type { Line } from '../../src/backend/changeLog';
import type { Question } from '../../src/domain/model';
import { quota, refuse, toAQuestion } from '../adapters/memRepo';
import { deferred } from '../fixtures/deferred';
import { clock, limit, open, pendingApply, world, type World } from './draftReplyFixture';
import { processTimeout, waitForStep } from '../deadlines';

vi.setConfig({ testTimeout: processTimeout });

/** Trace actual rounds, not busy calls to run(), and wait for the entire startup run. */
function traceReplyRounds(store: Store) {
  const worker = store['replyRound'];
  const run = vi.spyOn(worker, 'run');
  const execute = worker['runReplyRound'].bind(worker);
  const active = new AsyncLocalStorage<number>();
  let round = 0;
  worker['runReplyRound'] = (all) => active.run(++round, () => execute(all));
  return { run, current: () => active.getStore() };
}

/** Pause the first question transaction before it reaches the shared append. */
function gateQuestionWrite(repo: World['repo']) {
  const entered = deferred<void>();
  const release = deferred<void>();
  const transaction = repo.transaction.bind(repo);
  let gated = false;
  repo.transaction = async (tx) => {
    if (!gated && tx.writes?.some((write) => write.kind === 'question')) {
      gated = true;
      entered.resolve();
      await release.promise;
    }
    return transaction(tx);
  };
  return { entered: entered.promise, release: release.resolve };
}

async function probeReplyFolder(store: Store) {
  const probe = store.probeOnce();
  await vi.advanceTimersByTimeAsync(0);
  await probe;
}

async function retireDraftStore(store: Store) {
  await store.quiesce();
  store.closing();
  store.dispose();
}

/** Follow Store state rather than sampling the journal after a fixed delay. */
async function stopDraftBatch(w: World, picked: Question[]) {
  const stopped = deferred<void>();
  const unsubscribe = w.store.subscribe(() => {
    if (picked.every((q) => w.store.hasKeptReply(w.now(q.id).draft?.opId ?? ''))) stopped.resolve();
  });
  try {
    w.answer();
    await runDraftAll(w.store, w.dealId);
    await waitForStep(stopped.promise, 'the draft batch to stop', 25_000);
  } finally {
    unsubscribe();
  }
}

function writesFoundQuestion(payload: string): boolean {
  if (!toAQuestion(payload) || !payload.includes('"status":"found"')) return false;
  return payload.trim().split('\n').some((text) => {
    const line = JSON.parse(text) as Line;
    return line.recs?.some(({ kind, data }) =>
      kind === 'question' && (data as Question | null)?.draft?.status === 'found');
  });
}

function traceFoundWrites(shared: World['d']['shared'], store: Store, currentRound: () => number | undefined) {
  const writes: { round: number | undefined; at: number }[] = [];
  const append = shared.append;
  shared.append = (file, payload) => {
    if (writesFoundQuestion(payload)) {
      writes.push({ round: currentRound(), at: store.now() });
    }
    append.call(shared, file, payload);
  };
  return writes;
}

const restartCase = '500 stopped replies and a restart with the disk still full: '
  + 'one refused write and a few journal writes, not one each';

it(restartCase, async () => {
  const w = await world((i) => i < 500);
  const stop = refuse(w.repo.shared, writesFoundQuestion, quota);
  const picked = w.qs().filter((q) => !q.response);
  await stopDraftBatch(w, picked);
  expect(pendingApply(w)).toBe(500);
  await retireDraftStore(w.store);
  await w.repo.close();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const again = open(w.d, w.local);
  const gap = 60_000;
  Object.assign(again.store.replyWait, { first: gap, max: gap });
  const trace = traceReplyRounds(again.store);
  const gate = gateQuestionWrite(again.repo);
  const refused = traceFoundWrites(w.d.shared, again.store, trace.current);
  let opsWrites = 0;
  const write = w.d.local.append.bind(w.d.local);
  w.d.local.append = (name, payload) => {
    if (name === 'ops.json') opsWrites++;
    write(name, payload);
  };
  try {
    const at = again.store.now();
    const boot = again.store.boot();
    await vi.advanceTimersByTimeAsync(0);
    await boot;
    await waitForStep(gate.entered, 'the restarted draft reply write to start', 25_000);
    await again.store.loadDeal(w.dealId, { gaps: false });
    await probeReplyFolder(again.store);
    gate.release();
    await trace.run.mock.results[0].value;
    expect(refused).toEqual([{ round: 1, at }]);
    expect(opsWrites).toBeLessThan(20);
    expect(pendingApply(again)).toBe(500);
    await vi.advanceTimersByTimeAsync(gap - 1);
    expect(refused).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await trace.run.mock.results.at(-1)?.value;
    expect(refused).toEqual([{ round: 1, at }, { round: 2, at: at + gap }]);
    expect(pendingApply(again)).toBe(500);
    stop();
    await probeReplyFolder(again.store);
    await trace.run.mock.results.at(-1)?.value;
    expect(picked.every((q) => again.store.get().questions[q.id]?.draft?.status === 'found')).toBe(true);
    expect(pendingApply(again)).toBe(0);
  } finally {
    gate.release();
    stop();
    w.d.local.append = write;
    await retireDraftStore(again.store);
    await again.repo.close();
    vi.useRealTimers();
  }
}, 180_000);

it.each([1, 5])('Retry Now during a refused round starts a second round at once (%i tries)', async (tries) => {
  limit.replyTries = tries;
  const w = await world((i) => i === 0);
  const stop = refuse(w.repo.shared, writesFoundQuestion, quota);
  await stopDraftBatch(w, [w.qs()[0]]);
  await retireDraftStore(w.store);
  await w.repo.close();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const again = open(w.d, w.local);
  const gap = 60_000;
  Object.assign(again.store.replyWait, { first: gap, max: gap });
  const trace = traceReplyRounds(again.store);
  const gate = gateQuestionWrite(again.repo);
  const refused = traceFoundWrites(w.d.shared, again.store, trace.current);
  try {
    const at = again.store.now();
    const boot = again.store.boot();
    await vi.advanceTimersByTimeAsync(0);
    await boot;
    await waitForStep(gate.entered, 'the refused draft reply write to start', 25_000);
    again.store['retryNow'].run();
    gate.release();
    await trace.run.mock.results[0].value;
    expect(refused).toEqual([{ round: 1, at }, { round: 2, at }]);
    expect(pendingApply(again)).toBe(1);
  } finally {
    gate.release();
    stop();
    await retireDraftStore(again.store);
    await again.repo.close();
    vi.useRealTimers();
    limit.replyTries = 5;
  }
});

it('a reconnect during the last refused try retries the reply immediately', async () => {
  limit.replyTries = 1;
  const w = await world((i) => i === 0);
  const picked = [w.qs()[0]];
  const back = refuse(w.repo.shared, writesFoundQuestion, () => Object.assign(new Error('EIO'), { code: 'EIO' }));
  await stopDraftBatch(w, picked);
  await retireDraftStore(w.store);
  await w.repo.close();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const again = open(w.d, w.local);
  const trace = traceReplyRounds(again.store);
  const refused = deferred<void>();
  const report = deferred<void>();
  const tryReply = again.store['tryReply'].bind(again.store);
  again.store['tryReply'] = async (...args) => {
    const result = await tryReply(...args);
    if (!result.ok && result.error.kind === 'unreachable') {
      refused.resolve();
      await report.promise;
    }
    return result;
  };
  try {
    const boot = again.store.boot();
    await vi.advanceTimersByTimeAsync(0);
    await boot;
    await waitForStep(refused.promise, 'the last draft reply write to be refused', 25_000);
    expect(again.store.get().net.down).toBe(true);
    back();
    await probeReplyFolder(again.store);
    expect(again.store.get().net.down).toBe(false);
    report.resolve();
    await trace.run.mock.results[0].value;
    expect(again.store.get().questions[picked[0].id]?.draft?.status).toBe('found');
    expect(pendingApply(again)).toBe(0);
  } finally {
    report.resolve();
    back();
    await retireDraftStore(again.store);
    await again.repo.close();
    vi.useRealTimers();
    limit.replyTries = 5;
  }
});

it('Retry Now requeues a stopped reply but leaves a held reply stopped', async () => {
  const w = await world((index) => index < 2);
  const [held, retryable] = w.qs();
  const stop = refuse(w.repo.shared, writesFoundQuestion, quota);
  limit.replyTries = 1;
  try {
    const heldOp = await w.draft(held);
    const retryableOp = await w.draft(retryable);
    const base = w.repo.peek('question', held.id)!.envelope.data as Question;
    const response = { dealId: w.dealId, questionId: held.id, response: 'Typed here' };
    expectOk(await w.store.dispatch(SetResponse, response, { quiet: true }));
    const peer = { by: 'tdoe', from: 'Tablet', at: clock.now() };
    expect(w.repo.peer.edit('question', held.id, { ...base, status: 'closed', updatedAt: peer.at }, peer))
      .toBe('conflict');
    await w.store['reloadTargets']([held.id]);
    w.answer();
    await Promise.all([w.store.settled(heldOp), w.store.settled(retryableOp)]);
    expect(w.store.hasKeptReply(heldOp)).toBe(true);
    expect(w.store.hasKeptReply(retryableOp)).toBe(true);

    stop();
    const retry = w.store['retryNow'].run();
    expect(w.now(held.id).draft?.status).toBe('failed');
    await retry;
    expect(w.now(retryable.id).draft?.status).toBe('found');
    expect(w.store.hasKeptReply(heldOp)).toBe(true);
    expect(pendingApply(w)).toBe(1);
  } finally {
    stop();
    w.answer();
    await retireDraftStore(w.store);
    await w.repo.close();
    limit.replyTries = 5;
  }
});
