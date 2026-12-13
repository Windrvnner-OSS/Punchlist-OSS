// @vitest-environment node
import { processTimeout } from '../deadlines';
import type { Worker } from 'node:worker_threads';
import { expect, test } from 'vitest';
import { errorText } from '../../src/domain/result';
import { batches, releaseEncode, start, waitForEncode } from './meaningWorkerKit';

test('keeps the worker error event cause on an in-flight request', async () => {
  const { search, gate, spawn } = start('error-event');
  const pending = search.rank('deal', 'hold', ['document']);
  await waitForEncode(gate);
  const worker: Worker = spawn.mock.results[0].value;
  const crash = new Error('worker thread crashed', { cause: new Error('encoder access denied') });
  worker.emit('error', crash);
  releaseEncode(gate);
  const result = await pending;
  expect(result.result.ok ? '' : errorText(result.result.error)).toContain('encoder access denied');
}, processTimeout);

test.each([0, 1])('replays an interrupted pair batch within restart budget %i', async (retries) => {
  const { search, gate, spawn } = start(`pair-restart-${retries}`, retries);
  await search.put('deal', 'a', batches('first'));
  await search.put('deal', 'b', batches('second'));
  const blocked = Promise.allSettled([search.put('deal', 'interrupted', batches('hold'))]);
  await waitForEncode(gate);

  const worker: Worker = spawn.mock.results[0].value;
  const pending = search.scoreCandidatePairs('deal', [['a', 'b']]);
  const settled = Promise.allSettled([pending]);
  await worker.terminate();

  expect(await blocked).toMatchObject([{ status: 'rejected' }]);
  expect(await settled).toEqual(retries ? [{
    status: 'fulfilled', value: { model: 'small', scores: new Map([['["a","b"]', 1]]) },
  }] : [{
    status: 'rejected', reason: expect.objectContaining({ message: 'The meaning search worker stopped.' }),
  }]);
  expect(spawn).toHaveBeenCalledTimes(1 + retries);
}, processTimeout);
