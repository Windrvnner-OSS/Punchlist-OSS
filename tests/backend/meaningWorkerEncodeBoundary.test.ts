// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { deferred } from '../fixtures/deferred';
import { start, batches, waitForEncode, releaseEncode } from './meaningWorkerKit';

test('acknowledges encoded batches and serves a waiting rank between batches', async () => {
  const { search, gate } = start('boundary');
  await search.put('deal', 'prior', batches('credit agreement'));
  const yielded = vi.fn();
  const finalBatch = deferred<void>();
  async function* input() {
    yield ['hold'];
    yielded();
    await finalBatch.promise;
    yield ['final page'];
  }
  const pending = search.put('deal', 'pending', input());
  const completion = Promise.allSettled([pending]);
  try {
    await waitForEncode(gate);
    expect(yielded).not.toHaveBeenCalled();
    const rank = search.rank('deal', 'credit', ['prior', 'pending']);
    // The host can request a rank before acknowledging the worker's next batch.
    releaseEncode(gate);
    expect(await rank).toMatchObject({ result: { ok: true, value: new Map([['prior', 1]]) } });
    finalBatch.resolve();
    await pending;
    expect(await search.needs('deal', 'pending')).toBe(false);
  } finally {
    releaseEncode(gate);
    finalBatch.resolve();
    await completion;
  }
});
