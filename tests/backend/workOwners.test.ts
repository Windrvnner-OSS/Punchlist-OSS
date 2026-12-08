// @vitest-environment node
// #2009: work belongs to the commands waiting on it. It ends when its last waiting command is stopped; work with no
// waiting command (adopted) ends only with the host.
import { expect, it } from 'vitest';
import { currentStopSignal, withoutSignInRequest, withStopSignal } from '../../src/backend/signInToken';
import { WorkOwners } from '../../src/backend/workOwners';

const owner = () => new AbortController();

it('aborts the work with the last owner\'s reason when that owner is stopped', () => {
  const work = new WorkOwners();
  const a = owner();
  work.join(a.signal);
  a.abort(new Error('stopped by a'));
  expect(work.signal.aborted).toBe(true);
  expect((work.signal.reason as Error).message).toBe('stopped by a');
});

it('keeps the work while another owner is waiting, and ends it with the second stop', () => {
  const work = new WorkOwners();
  const [a, b] = [owner(), owner()];
  work.join(a.signal);
  work.join(b.signal);
  a.abort(new Error('a'));
  expect(work.signal.aborted).toBe(false);
  b.abort(new Error('b'));
  expect((work.signal.reason as Error).message).toBe('b');
});

it('does not abort when an owner finishes normally, and adopts the work once none is left', () => {
  const work = new WorkOwners();
  const a = owner();
  work.join(a.signal);
  work.finish(a.signal);
  expect(work.signal.aborted).toBe(false);
  expect(work.adopted).toBe(true);
  a.abort(new Error('the connection closed after the command ended'));
  expect(work.signal.aborted).toBe(false);
});

it('keeps work running that another owner still waits on when one finishes', () => {
  const work = new WorkOwners();
  const [a, b] = [owner(), owner()];
  work.join(a.signal);
  work.join(b.signal);
  work.finish(a.signal);
  expect(work.adopted).toBe(false);
  b.abort(new Error('b'));
  expect(work.signal.aborted).toBe(true);
});

it('adopted work ignores an owner\'s stop, and a joiner of adopted work is not an owner', () => {
  const work = new WorkOwners();
  work.join(undefined);
  const a = owner();
  work.join(a.signal);
  a.abort(new Error('a'));
  expect(work.signal.aborted).toBe(false);
});

it('ends at once when it is joined by an owner that has already stopped', () => {
  const work = new WorkOwners();
  const a = owner();
  a.abort(new Error('already'));
  work.join(a.signal);
  expect((work.signal.reason as Error).message).toBe('already');
});

it('absorbs the owners of work merged into it, adopted when either was', () => {
  const kept = new WorkOwners();
  const other = new WorkOwners();
  const [a, b] = [owner(), owner()];
  kept.join(a.signal);
  other.join(b.signal);
  kept.absorb(other);
  a.abort(new Error('a'));
  expect(kept.signal.aborted).toBe(false);
  b.abort(new Error('b'));
  expect(kept.signal.aborted).toBe(true);
  const app = new WorkOwners();
  app.join(undefined);
  const mine = new WorkOwners();
  mine.absorb(app);
  expect(mine.adopted).toBe(true);
});

it('holds no listener on a stopped owner after it finished or the work ended', () => {
  const work = new WorkOwners();
  const a = owner();
  work.join(a.signal);
  work.finish(a.signal);
  work.finish(a.signal);
  expect(work.count).toBe(0);
});

it('a watcher timer made by a command has no stop of its own, so a join it makes adopts', async () => {
  const stop = owner();
  const seen = await new Promise<AbortSignal | undefined>((resolve) => {
    withStopSignal(stop.signal, () => {
      const timer = withoutSignInRequest(() => setInterval(() => {
        clearInterval(timer);
        resolve(currentStopSignal());
      }, 5));
    });
  });
  expect(seen).toBeUndefined();
});

it('a join with no stop leaves work a command owns as it is, and only the first join decides who owns it', () => {
  const work = new WorkOwners();
  const a = owner();
  work.join(a.signal);
  work.join(undefined);
  expect(work.adopted).toBe(false);
  a.abort(new Error('a'));
  expect(work.signal.aborted).toBe(true);
});
