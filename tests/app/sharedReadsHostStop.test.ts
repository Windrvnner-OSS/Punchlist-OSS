import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// #2009: work that callers share (the issues list preview read and its attachment, the unresolved phrasing run) ends
// with `stop host` (`store.shared`), as it ends the background work a request starts (`store.detached`). The reads
// also end when the last caller waiting on them is stopped (sharedReadOwners.test.ts); the attachment, a file write a
// stop does not touch, never takes a caller's stop.
import { expectOk } from '../expectOk';
import { expect, it, vi } from 'vitest';
import { ApplyIssuesList, PreviewIssuesList } from '../../src/app/actions/issuesList';
import { PreviewUnresolved } from '../../src/app/actions/unresolved';
import { sha256 } from '../../src/domain/sha256';
import { docIdFor } from '../../src/domain/documentId';
import { ok, resultValue } from '../../src/domain/result';
import { tokenHolder } from '../../src/backend/signInToken';
import { largeDeal, make } from './dealKit';
import { hungModel, inRequest } from './stopStandIn';

vi.setConfig(processDeadlines('testTimeout'));

const text = 'the pasted list';
const points = [{ n: '1', title: 'Sponsor point', workstream: 'Legal', text: 'The sponsor asks for a bond.' }];

async function stoppingDeal() {
  const host = new AbortController();
  const made = make({ stopping: host.signal });
  const dealId = await largeDeal(made);
  const { store } = made;
  store.services.ai.issuesList = (async () => ok({ points })) as never;
  store.services.docs.attach = (async (_id: string, { name, bytes }: { name: string; bytes: Uint8Array }) =>
    ok({ doc: name, docId: docIdFor(sha256(bytes)) })) as never;
  store.services.ai.askedAlready = async () => ok(null);
  return { store, dealId, host };
}

/** Starts `run` in a caller's request, holds it on `hung`, and checks `stop host` ends the held work. */
async function endsOnlyWithTheHost(
  host: AbortController, hung: ReturnType<typeof hungModel>, run: () => Promise<{ ok: boolean }>,
) {
  const caller = new AbortController();
  const result = inRequest(caller, run);
  await vi.waitFor(() => expect(hung.calls).toBe(1));
  expect(hung.stopped?.aborted).toBe(false);
  host.abort(new Error('The host is stopping'));
  expect(hung.stopped?.aborted).toBe(true);
  expect((await result).ok).toBe(false);
  expect(caller.signal.aborted).toBe(false);
}

it('stop host ends a shared issues list preview read', async () => {
  const { store, dealId, host } = await stoppingDeal();
  const hung = hungModel();
  store.services.ai.issuesList = hung.call as never;
  await endsOnlyWithTheHost(host, hung, () => PreviewIssuesList.run(store, { dealId, text }));
});

it('stop host ends a shared issues list attachment', async () => {
  const { store, dealId, host } = await stoppingDeal();
  const { doc, items } = resultValue(await PreviewIssuesList.run(store, { dealId, text }));
  const hung = hungModel();
  store.services.docs.attach = hung.call as never;
  await endsOnlyWithTheHost(host, hung, () => ApplyIssuesList.run(store, { dealId, doc, points: [...items] }));
});

it('stop host ends a shared unresolved phrasing run', async () => {
  const { store, dealId, host } = await stoppingDeal();
  const hung = hungModel();
  store.services.ai.phrase = hung.call as never;
  await endsOnlyWithTheHost(host, hung, () => PreviewUnresolved.run(store, { dealId }));
});

/** Work held until `release`, which counts whether it settled. */
function gated<T>(value: T) {
  const state = { settled: false, calls: 0 };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const call = async () => {
    state.calls++;
    await gate;
    state.settled = true;
    return value;
  };
  return { state, call, release };
}

/** Starts `run` in a caller's request, stops the caller, and checks the Store's drain waits for the shared work. */
async function drainWaitsFor(
  store: Awaited<ReturnType<typeof stoppingDeal>>['store'], work: ReturnType<typeof gated>,
  run: () => Promise<{ ok: boolean }>,
) {
  const caller = new AbortController();
  const result = inRequest(caller, run);
  await vi.waitFor(() => expect(work.state.calls).toBe(1));
  caller.abort(new Error('The caller went away'));
  expect(await result).toMatchObject({ ok: false, error: { reason: 'stopped' } });
  let drained = false;
  const drain = store.quiesce().then(() => { drained = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(drained).toBe(false);
  work.release();
  await drain;
  expect(work.state.settled).toBe(true);
}

it('the Store drain waits for a shared issues list preview read its caller stopped waiting on', async () => {
  const { store, dealId } = await stoppingDeal();
  const work = gated(ok({ points }));
  store.services.ai.issuesList = work.call as never;
  await drainWaitsFor(store, work, () => PreviewIssuesList.run(store, { dealId, text }));
});

it('the Store drain waits for a shared issues list attachment its caller stopped waiting on', async () => {
  const { store, dealId } = await stoppingDeal();
  const { doc, items } = resultValue(await PreviewIssuesList.run(store, { dealId, text }));
  const work = gated(ok({ doc: doc.doc, docId: doc.docId }));
  store.services.docs.attach = work.call as never;
  await drainWaitsFor(store, work, () => ApplyIssuesList.run(store, { dealId, doc, points: [...items] }));
});

it('the Store drain waits for a shared unresolved phrasing run its caller stopped waiting on', async () => {
  const { store, dealId } = await stoppingDeal();
  const work = gated(ok([]));
  store.services.ai.phrase = work.call as never;
  await drainWaitsFor(store, work, () => PreviewUnresolved.run(store, { dealId }));
});

it('a shared preview read whose token is refused waits for a new one, though its first caller left', async () => {
  const { store, dealId } = await stoppingDeal();
  const holder = tokenHolder({ token: 'old' });
  let reads = 0;
  store.services.ai.issuesList = (async () => {
    reads++;
    // the provider refuses the token in the middle of the read; the read waits for the replacement
    holder.refused('old');
    await holder.get();
    return ok({ points });
  }) as never;
  const first = new AbortController();
  const second = new AbortController();
  const firstWait = holder.withRequest(first.signal, () => PreviewIssuesList.run(store, { dealId, text }));
  await vi.waitFor(() => expect(holder.waiting()).toBe(true));
  // a later page joins the read the first page started
  const secondWait = holder.withRequest(second.signal, () => PreviewIssuesList.run(store, { dealId, text, page: 2 }));
  first.abort(new Error('The caller went away'));
  expect(await firstWait).toMatchObject({ ok: false, error: { reason: 'stopped' } });
  holder.set('new');
  const read = await secondWait;
  expectOk(read);
  expect(reads).toBe(1);
});
