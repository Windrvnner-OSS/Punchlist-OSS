import { processDeadlines } from '../setup/processDeadlines';
import { afterEach, expect, it, vi } from 'vitest';
import { draftLines, limit, world } from './draftReplyFixture';
import { runIntent } from './runNoticeAction';
import { quota, refuse, toAQuestion } from '../adapters/memRepo';

vi.setConfig(processDeadlines('testTimeout'));

afterEach(() => vi.useRealTimers());

it('a full disk exposes an admitted Retry Now notice that stays dismissed', async ({ onTestFinished }) => {
  const { store, repo, qs, draft, answer } = await world();
  onTestFinished(() => store.closing());
  vi.useFakeTimers();
  const opId = await draft(qs()[11]);
  refuse(repo.shared, toAQuestion, quota);
  answer();
  await store.settled(opId);
  await vi.advanceTimersByTimeAsync(30);
  const sticky = () => store.get().ui.toasts.filter((toast) => toast.sticky);
  expect(sticky().map(({ text, action }) => [text, action?.label])).toEqual([
    ['Draft not saved: storage is full ·', 'Retry Now'],
  ]);
  expect(sticky()[0].action).toMatchObject({ intentId: expect.any(String) });
  expect(sticky()[0].action).not.toHaveProperty('run');

  for (let round = 0; round < 3; round++) {
    for (const toast of sticky()) store.dismissToast(toast.id);
    await vi.advanceTimersByTimeAsync(120);
    expect(sticky()).toEqual([]);
  }
});

it('Retry Now writes the kept draft exactly once when storage has room again', async ({ onTestFinished }) => {
  const deal = await world();
  const { store } = deal;
  onTestFinished(() => store.closing());
  vi.useFakeTimers();
  const question = deal.qs()[11];
  const opId = await deal.draft(question);
  const restore = refuse(deal.repo.shared, toAQuestion, quota);
  deal.answer();
  await store.settled(opId);
  for (let retry = 1; retry < limit.replyTries; retry++) {
    await vi.advanceTimersByTimeAsync(store.replyWait.max);
  }
  expect(store.hasKeptReply(opId)).toBe(true);
  const notice = store.get().ui.toasts.find(({ action }) => action?.label === 'Retry Now');
  restore();
  const result = await runIntent(store, notice?.action?.intentId);
  expect(result).toMatchObject({ ok: true });
  await vi.waitFor(() => expect(deal.now(question.id).draft?.status).toBe('found'));
  expect(draftLines(deal, question.id)).toHaveLength(1);
});

it('a held notice stays through an unrelated write that succeeds', async ({ onTestFinished }) => {
  const deal = await world();
  const { store, repo } = deal;
  onTestFinished(() => store.closing());
  vi.useFakeTimers();
  store.holdToasts();
  const opId = await deal.draft(deal.qs()[11]);
  const restore = refuse(repo.shared, toAQuestion, quota);
  deal.answer();
  await store.settled(opId);
  await vi.advanceTimersByTimeAsync(30);
  const sticky = () => store.get().ui.toasts.filter((toast) => toast.sticky).map(({ text }) => text);
  expect(sticky()).toHaveLength(1);
  restore();
  const other = await deal.draft(deal.qs()[12]);
  deal.answer();
  await store.settled(other);
  await vi.advanceTimersByTimeAsync(30);
  expect(sticky()).toHaveLength(1);
});
