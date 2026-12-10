import { expect, it } from 'vitest';
import { ReplyRound, type WaitingReply } from '../../src/app/storeReplies';
import { fail } from '../../src/domain/result';

/** A kept reply whose write is refused with a service's words keeps those words as the reason shown on the draft. */
const roundOver = (attempt: () => Promise<unknown>) => {
  const reply = { cmd: {}, input: {}, tries: 0, due: 0, gap: 1000 } as unknown as WaitingReply;
  const waiting = new Map([['r1', reply]]);
  const store = { quiescing: false, now: () => 1_000, replyWait: { first: 1000, max: 8000 }, after: () => () => {} };
  const hooks = {
    waiting, attempt, hold: async () => {}, end: () => {}, stop: () => {}, keep: async () => true, delay: () => {},
  };
  return { reply, round: new ReplyRound(store as never, hooks as never) };
};

it('keeps the cause of a failed write retry as the reason', async () => {
  const refused = () => Promise.resolve(
    fail({ kind: 'failed', message: 'The write failed', cause: 'ENOSPC: disk full' }),
  );
  const { reply, round } = roundOver(refused);
  await round.run(true);
  expect(reply.why).toBe('The write failed (ENOSPC: disk full)');
});

it('keeps the error a retry threw as the reason, not a fixed word', async () => {
  const { reply, round } = roundOver(() => Promise.reject(new Error('disk diagnostic')));
  await round.run(true);
  expect(reply.why).toBe('threw (disk diagnostic)');
});

it('D2 failure text carries cause and identity (operation reply)', async () => {
  const refused = async () => fail({
    kind: 'conflict', message: 'The write failed', expected: 4, actual: 7,
    recordId: 'operation-record-id', cause: 'Service (model): exact refusal',
  });
  const { reply, round } = roundOver(refused);
  await round.run(true);
  expect(reply.why).toContain('operation-record-id');
  expect(reply.why).toContain('actual: 7');
  expect(reply.why).toContain('Service (model): exact refusal');
});
