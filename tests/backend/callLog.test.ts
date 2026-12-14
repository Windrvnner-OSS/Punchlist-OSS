import { expect, it, vi } from 'vitest';
import { callLog, wrapService } from '../../src/backend/callLog';
import { recordCallRejection, recordTransportRetry, withCall, withCallReview } from '../../src/backend/callTrace';
import { createGate } from '../../src/backend/modelGate';
import { StandInService } from '../../src/backend/service';
import { memoryFolder } from '../adapters/memoryFolder';

const request = { model: 'standard', prompt: 'Read this item' };

it('appends the call trace without flushing', async () => {
  const folder = memoryFolder();
  const append = vi.spyOn(folder, 'append');
  const service = wrapService(new StandInService(), createGate({ max: () => 1 }), callLog(folder));
  await service.complete(request);
  expect(append).toHaveBeenCalledExactlyOnceWith(
    'calls.1.jsonl', expect.any(String), undefined, { flush: false },
  );
});

it('writes 2,000 logical calls from 40 items with model, timing, token and retry details', async () => {
  const log = callLog(memoryFolder(), () => 16_000_000);
  const standIn = new StandInService(({ prompt }) => {
    if (prompt.startsWith('reject')) {
      recordTransportRetry(new Error('HTTP 503: service unavailable'));
      return 'unusable reply';
    }
    return 'usable reply';
  });
  standIn.usageOf = () => ({ input: 12, output: 6 });
  const service = wrapService(standIn, createGate({ max: () => 4 }), log);
  await Promise.all(Array.from({ length: 2000 }, (_, index) => withCall({
    runId: 'run-1', step: 'draft', item: String(index % 40), agent: 'draft agent',
  }, async () => {
    const reply = await service.complete({ ...request, prompt: 'reject this' });
    recordCallRejection(new Error('Reply is missing the required item'), reply);
    return service.complete(request);
  })));
  const entries = log.read({ runId: 'run-1', step: 'draft' });
  expect(entries).toHaveLength(2000);
  expect(new Set(entries.map((entry) => 'item' in entry && entry.item)).size).toBe(40);
  for (const entry of entries) {
    expect(entry).toMatchObject({
      runId: 'run-1', step: 'draft', item: expect.any(String), agent: 'draft agent', attempt: 3,
      'error.type': 'Error', errors: ['HTTP 503: service unavailable', 'Reply is missing the required item'],
      replies: ['unusable reply'],
      start: expect.any(String), durationMs: expect.any(Number), queueWaitMs: expect.any(Number),
      'gen_ai.operation.name': 'text_completion', 'gen_ai.provider.name': 'stand-in',
      'gen_ai.request.model': 'standard', 'gen_ai.usage.input_tokens': 24, 'gen_ai.usage.output_tokens': 12,
    });
  }
});

it('rotates at the byte cap and keeps the newest numbered entry', async () => {
  const folder = memoryFolder();
  const cap = 8000;
  const log = callLog(folder, () => cap);
  const service = wrapService(new StandInService(), createGate({ max: () => 4 }), log);
  await Promise.all(Array.from({ length: 2000 }, (_, index) => withCall({
    runId: 'run', step: 'draft', item: String(index), agent: null,
  }, () => service.complete(request))));
  expect(folder.list()).not.toContain('calls.1.jsonl');
  expect(folder.list().reduce((sum, name) => sum + folder.size(name), 0)).toBeLessThanOrEqual(cap);
  expect(log.read({ item: '1999' })).toHaveLength(1);
});

it('keeps the newest error verbatim when its entry is larger than the entire cap', async () => {
  const folder = memoryFolder();
  const log = callLog(folder, () => 1000);
  const providerError = 'Provider refused this call.\n'.repeat(70);
  const standIn = new StandInService(({ prompt }) => {
    if (prompt === 'fail') throw new Error(providerError);
    return prompt;
  });
  const service = wrapService(standIn, createGate({ max: () => 1 }), log);
  await service.complete(request);
  await expect(service.complete({ ...request, prompt: 'fail' })).rejects.toThrow(providerError);
  expect(log.read()).toMatchObject([{ errors: [providerError] }]);
});

it('keeps credential retry diagnostics that arrive after the next attempt finishes', async () => {
  const { setImmediate } = await import('node:timers/promises');
  const { retrying } = await import('../../src/backend/requestRetry');
  const { deferred } = await import('../fixtures/deferred');
  const log = callLog(memoryFolder());
  const diagnostic = deferred<Error>();
  let first = true;
  const standIn = new StandInService(() => retrying(async () => {
    if (!first) return { kind: 'done', value: 'reply' };
    first = false;
    return { kind: 'renew', error: diagnostic.promise };
  }, { tries: 2, firstMs: 0 }));
  const service = wrapService(standIn, createGate({ max: () => 1 }), log);
  await expect(service.complete(request)).resolves.toBe('reply');
  diagnostic.resolve(new Error('The provider rejected the credential'));
  await setImmediate();
  expect(log.read()).toMatchObject([{
    attempt: 2, errors: [expect.stringContaining('The provider rejected the credential')],
  }]);
});

it('publishes a background call that starts after its inherited review has finished', async () => {
  const log = callLog(memoryFolder());
  const service = wrapService(new StandInService(), createGate({ max: () => 1 }), log);
  const start = Promise.withResolvers<void>();
  const later = await withCallReview(async () => ({
    call: start.promise.then(() => service.complete(request)),
  }));
  start.resolve();
  await later.call;
  expect(log.read()).toHaveLength(1);
});
