import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// #2009: previewing and applying an issues list stop with their caller. The preview read is shared by later pages, so
// a stop ends only the caller's own wait, never a read another caller joined.
import { expectOk } from '../expectOk';
import { expect, it, vi } from 'vitest';
import { ApplyIssuesList, PreviewIssuesList } from '../../src/app/actions/issuesList';
import { control } from '../../src/control';
import { currentStopSignal } from '../../src/backend/signInToken';
import { sha256 } from '../../src/domain/sha256';
import { docIdFor } from '../../src/domain/documentId';
import { ok, resultValue } from '../../src/domain/result';
import { deferred } from '../fixtures/deferred';
import { hungModel, inRequest } from './stopStandIn';
import { largeDeal, make } from './dealKit';

vi.setConfig(processDeadlines('testTimeout'));

const text = 'the pasted list';
const points = [{ n: '1', title: 'Sponsor point', workstream: 'Legal', text: 'The sponsor asks for a bond.' }];

async function listDeal(issuesList: () => Promise<unknown>) {
  const made = make();
  const dealId = await largeDeal(made);
  made.store.services.ai.issuesList = issuesList as never;
  made.store.services.docs.attach = (async (_id: string, { name, bytes }: { name: string; bytes: Uint8Array }) =>
    ok({ doc: name, docId: docIdFor(sha256(bytes)) })) as never;
  return { ...made, dealId };
}

it('ends a preview whose model read never answers when the caller stops, and a second preview works', async () => {
  const hung = hungModel();
  const { store, dealId } = await listDeal(hung.call);
  const caller = new AbortController();
  const stopped = inRequest(caller, () => PreviewIssuesList.run(store, { dealId, text }));
  await vi.waitFor(() => expect(hung.calls).toBe(1));
  caller.abort(new Error('The connection closed'));
  expect((await stopped).ok).toBe(false);
  store.services.ai.issuesList = (async () => ok({ points })) as never;
  expect(resultValue(await PreviewIssuesList.run(store, { dealId, text })).items).toHaveLength(1);
});

it('keeps a read a second caller joined when the first caller stops (the second still gets its result)', async () => {
  const answer = deferred<unknown>();
  const seenStop: unknown[] = [];
  const { store, dealId } = await listDeal(async () => {
    seenStop.push(currentStopSignal());
    return answer.promise;
  });
  const first = new AbortController();
  const second = new AbortController();
  const firstRun = inRequest(first, () => PreviewIssuesList.run(store, { dealId, text }));
  await vi.waitFor(() => expect(seenStop).toHaveLength(1));
  const secondRun = inRequest(second, () => PreviewIssuesList.run(store, { dealId, text, page: 2 }));
  first.abort(new Error('The connection closed'));
  expect((await firstRun).ok).toBe(false);
  const size = control.limits.searchPage;
  const returned = Array.from({ length: size + 3 }, (_, index) => ({
    n: String(index + 1), workstream: index % 2 ? 'Legal' : 'Financial',
    title: `Sponsor point ${index + 1}`, text: `The sponsor asks for bond schedule ${index + 1}.`,
  }));
  answer.resolve(ok({ points: returned }));
  const preview = resultValue(await secondRun);
  expect(preview).toMatchObject({ total: returned.length, page: 2, pages: 2, waiting: 0 });
  expect(preview.doc.docId).toBe(docIdFor(sha256(new TextEncoder().encode(text))));
  expect(preview.items.map(({ n, title, text, workstream }) => ({ n, title, text, workstream })))
    .toEqual(returned.slice(size));
  // the read runs under its callers' shared stop, not the first caller's own, so it was not ended with it
  expect(seenStop).toHaveLength(1);
  expect(seenStop[0]).not.toBe(first.signal);
  expect((seenStop[0] as AbortSignal).aborted).toBe(false);
});

it('does not keep a failed read after its first caller stopped', async () => {
  const answer = deferred<unknown>();
  const { store, dealId } = await listDeal(() => answer.promise);
  const caller = new AbortController();
  const run = inRequest(caller, () => PreviewIssuesList.run(store, { dealId, text }));
  caller.abort(new Error('The connection closed'));
  await run;
  answer.resolve({ ok: false, error: { kind: 'failed', message: 'Model refused' } });
  store.services.ai.issuesList = (async () => ok({ points })) as never;
  await vi.waitFor(async () => {
    expectOk(await PreviewIssuesList.run(store, { dealId, text, page: 2 }));
  });
});

it('ends an apply that reads the list itself when the caller stops, and writes nothing', async () => {
  const hung = hungModel();
  const { store, dealId } = await listDeal(hung.call);
  const before = Object.keys(store.get().ops).length;
  const caller = new AbortController();
  const stopped = inRequest(caller, () => ApplyIssuesList.run(store, { dealId, text }));
  await vi.waitFor(() => expect(hung.calls).toBe(1));
  caller.abort(new Error('The connection closed'));
  expect((await stopped).ok).toBe(false);
  expect(Object.keys(store.get().ops)).toHaveLength(before);
  store.services.ai.issuesList = (async () => ok({ points })) as never;
  expectOk(await ApplyIssuesList.run(store, { dealId, text }));
});
