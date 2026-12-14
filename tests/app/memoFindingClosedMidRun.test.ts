// #92: a finding closes while the memo model call is running. The memo is written from one reading of the deal: the
// model is asked again, so it never says "one open High risk" beside counts that say there are none.
import { expect, it } from 'vitest';
import { MakeDealMemo } from '../../src/app/actions/dealMemo';
import { CreateFinding, SetFindingStatus } from '../../src/app/commands/findings';
import { dealFindings } from '../../src/app/state';
import { ok } from '../../src/domain/result';
import { expectOk } from '../expectOk';
import { setupMemo } from './memoFixture';

const STALE = 'There is one open High risk: Missing escrow authorization.';
const FRESH = 'There are no open risks.';

it('a finding closed during the memo summary: the summary is asked again from the new state', async () => {
  const { store, dealId, document, writePath } = await setupMemo();
  expectOk(await store.dispatch(CreateFinding, {
    dealId, title: 'Missing escrow authorization', workstream: 'Legal', origin: 'human',
    body: ['No authorization was found.'],
  }));
  const id = Object.keys(store.get().findings)[0];
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // The stand-in reads the open findings when asked (as the backend does), then answers from that reading.
  store.services.ai.memo = async () => {
    calls++;
    const open = dealFindings(store.get(), dealId).filter((f) => f.status === 'open');
    if (calls === 1) await gate;
    return ok(open.length
      ? { summary: [STALE], ratings: { [id]: 'High' as const } }
      : { summary: [FRESH], ratings: {} });
  };
  const running = MakeDealMemo.run(store, { dealId, to: '/memo.pdf' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(calls).toBe(1);
  expectOk(await store.dispatch(SetFindingStatus, {
    dealId, findingId: id, status: 'closed', note: 'Authorization received',
  } as never, { quiet: true }));
  release();
  const result = await running;
  expectOk(result);
  const xml = String(document.mock.calls.at(-1)?.[0]);
  expect(writePath).toHaveBeenCalled();
  expect(xml, 'memo published the summary written before the finding closed').not.toContain(STALE);
  expect(calls, 'the model was asked again from the new state').toBe(2);
});

it('control: without the mid-run edit the summary is published as the model wrote it', async () => {
  const { store, dealId, document } = await setupMemo();
  expectOk(await store.dispatch(CreateFinding, {
    dealId, title: 'Missing escrow authorization', workstream: 'Legal', origin: 'human',
    body: ['No authorization was found.'],
  }));
  const id = Object.keys(store.get().findings)[0];
  store.services.ai.memo = async () => ok({ summary: [STALE], ratings: { [id]: 'High' as const } });
  expectOk(await MakeDealMemo.run(store, { dealId, to: '/memo.pdf' }));
  expect(String(document.mock.calls.at(-1)?.[0])).toContain(STALE);
});
