// @vitest-environment node
// #2009: work that callers share (the issues list preview read and its attachment, the unresolved phrasing run) never
// takes the stop of the caller that started it, but `stop host` ends it, as it ends the other work a request starts
// for the host (`store.detached`).
import { expect, it, vi } from 'vitest';
import { ApplyIssuesList, PreviewIssuesList } from '../../src/app/actions/issuesList';
import { PreviewUnresolved } from '../../src/app/actions/unresolved';
import { sha256Bytes } from '../../src/domain/checklist';
import { docIdFor } from '../../src/domain/documentId';
import { ok, resultValue } from '../../src/domain/result';
import { largeDeal, make } from './dealKit';
import { hungModel, inRequest } from './stopStandIn';

const text = 'the pasted list';
const points = [{ n: '1', title: 'Sponsor point', workstream: 'Legal', text: 'The sponsor asks for a bond.' }];

async function stoppingDeal() {
  const host = new AbortController();
  const made = make({ stopping: host.signal });
  const dealId = await largeDeal(made);
  const { store } = made;
  store.services.ai.issuesList = (async () => ok({ points })) as never;
  store.services.docs.attach = (async (_id: string, { name, bytes }: { name: string; bytes: Uint8Array }) =>
    ok({ doc: name, docId: docIdFor(sha256Bytes(bytes)) })) as never;
  store.services.ai.askedAlready = async () => ok(null);
  return { store, dealId, host };
}

/** Starts `run` in a caller's request, holds it on `hung`, and checks the held work runs under the host's stop only. */
async function endsOnlyWithTheHost(
  host: AbortController, hung: ReturnType<typeof hungModel>, run: () => Promise<{ ok: boolean }>,
) {
  const caller = new AbortController();
  const result = inRequest(caller, run);
  await vi.waitFor(() => expect(hung.calls).toBe(1));
  expect(hung.stopped).toBe(host.signal);
  host.abort(new Error('The host is stopping'));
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
