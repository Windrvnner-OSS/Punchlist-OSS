// @vitest-environment node
import type { Worker } from 'node:worker_threads';
import { expect, test } from 'vitest';
import { errorText } from '../../src/domain/result';
import { releaseEncode, start, waitForEncode } from './meaningWorkerKit';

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
});
