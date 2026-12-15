// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { deferred } from '../fixtures/deferred';
import { start, startShared, batches, waitForEncode, releaseEncode } from './meaningWorkerKit';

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

test('keeps queued needs, missing and adopt alive while the host prepares the next ingestion batch', async () => {
  const { search, sharedSearch } = startShared('adopting', 100);
  const ids = Array.from({ length: 120 }, (_, index) => `document-${index}`);
  for (const id of ids) await sharedSearch.put('deal', id, batches('first page', 'second page', 'third page'));
  await sharedSearch.cover('deal', { docIds: ids, completeListing: true });
  vi.useFakeTimers();
  await search.missing('deal', ids);
  const pulled = deferred<void>();
  const resume = deferred<void>();
  async function* input() {
    yield ['first page'];
    pulled.resolve();
    await resume.promise;
    yield ['second page'];
  }
  const put = search.put('deal', 'underway', input());
  const settled = Promise.allSettled([put]);
  try {
    await pulled.promise;
    const waiting = [
      search.needs('deal', ids[0]),
      search.missing('deal', ids.slice(1)),
      Promise.resolve().then(() => search.adopt('deal', ids)),
    ];
    const replies = Promise.allSettled(waiting);
    await vi.advanceTimersByTimeAsync(150);
    resume.resolve();
    await put;
    expect(await replies).toEqual([
      { status: 'fulfilled', value: false },
      { status: 'fulfilled', value: ids.slice(1) },
      { status: 'fulfilled', value: ids.slice(1) },
    ]);
    expect(await search.missing('deal', [...ids, 'underway'])).toEqual([]);
  } finally {
    resume.resolve();
    await settled;
  }
});
