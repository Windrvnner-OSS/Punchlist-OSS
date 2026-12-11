import { processDeadlines } from '../setup/processDeadlines';
// @vitest-environment node
// #2009: a shared read belongs to the callers waiting on it. It ends when the last of them is stopped, and goes on
// while another still waits; a caller's own stop always ends its own wait at once.
import { expectOk } from '../expectOk';
import { expect, it, vi } from 'vitest';
import { PreviewIssuesList } from '../../src/app/actions/issuesList';
import { ok } from '../../src/domain/result';
import { largeDeal, make } from './dealKit';
import { hungModel, inRequest } from './stopStandIn';

vi.setConfig(processDeadlines('testTimeout'));

const text = 'the pasted list';
const points = [{ n: '1', title: 'Sponsor point', workstream: 'Legal', text: 'The sponsor asks for a bond.' }];

async function dealWithHeldRead() {
  const made = make({ stopping: new AbortController().signal });
  const dealId = await largeDeal(made);
  const hung = hungModel();
  made.store.services.ai.issuesList = hung.call as never;
  return { store: made.store, dealId, hung };
}

it('a shared read with one caller ends when that caller is stopped', async () => {
  const { store, dealId, hung } = await dealWithHeldRead();
  const caller = new AbortController();
  const result = inRequest(caller, () => PreviewIssuesList.run(store, { dealId, text }));
  await vi.waitFor(() => expect(hung.calls).toBe(1));
  caller.abort(new Error('The caller went away'));
  expect(await result).toMatchObject({ ok: false, error: { reason: 'stopped' } });
  expect(hung.stopped?.aborted).toBe(true);
});

it('a shared read a second caller joined goes on when the first is stopped, and ends with the second', async () => {
  const { store, dealId, hung } = await dealWithHeldRead();
  const [first, second] = [new AbortController(), new AbortController()];
  const firstWait = inRequest(first, () => PreviewIssuesList.run(store, { dealId, text }));
  await vi.waitFor(() => expect(hung.calls).toBe(1));
  const secondWait = inRequest(second, () => PreviewIssuesList.run(store, { dealId, text, page: 2 }));
  await new Promise((resolve) => setTimeout(resolve, 20));
  first.abort(new Error('first went away'));
  expect(await firstWait).toMatchObject({ ok: false, error: { reason: 'stopped', message: 'first went away' } });
  expect(hung.stopped?.aborted).toBe(false);
  second.abort(new Error('second went away'));
  expect(await secondWait).toMatchObject({ ok: false, error: { reason: 'stopped' } });
  expect(hung.stopped?.aborted).toBe(true);
});

it('a caller that finds the read already ended by a stop starts a new read', async () => {
  const { store, dealId, hung } = await dealWithHeldRead();
  const first = new AbortController();
  const firstWait = inRequest(first, () => PreviewIssuesList.run(store, { dealId, text }));
  await vi.waitFor(() => expect(hung.calls).toBe(1));
  first.abort(new Error('first went away'));
  await firstWait;
  store.services.ai.issuesList = (async () => ok({ points })) as never;
  const later = await inRequest(new AbortController(), () => PreviewIssuesList.run(store, { dealId, text, page: 2 }));
  expectOk(later);
});
