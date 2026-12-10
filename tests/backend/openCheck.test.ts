// @vitest-environment node
// #2009: the round-open read comes after each model answer of a batch, and writes between answers cost none.
import { expect, it } from 'vitest';
import { deferred } from '../fixtures/deferred';
import { readAfterEachAnswer } from '../../src/backend/openCheck';

it('reads once after each answer, and not between writes', async () => {
  let answers = 0;
  let reads = 0;
  const check = readAfterEachAnswer(async () => { reads++; }, () => answers);
  await check(); await check(); await check();
  expect(reads).toBe(1);
  answers++;
  await check(); await check();
  expect(reads).toBe(2);
});

it('refuses the first write after an answer that came once the round had ended', async () => {
  let answers = 0;
  let ended = false;
  const check = readAfterEachAnswer(async () => { if (ended) throw new Error('stale'); }, () => answers);
  await check();
  ended = true;
  answers++;
  await expect(check()).rejects.toThrow('stale');
});

it('does not let a concurrent write bypass an in-flight round guard', async () => {
  const gate = deferred<void>();
  const check = readAfterEachAnswer(() => gate.promise, () => 1);
  const first = check();
  const second = check();
  const outcomes = Promise.allSettled([first, second]);
  gate.reject(new Error('The peer ended the round'));
  expect((await outcomes).map(({ status }) => status)).toEqual(['rejected', 'rejected']);
});
