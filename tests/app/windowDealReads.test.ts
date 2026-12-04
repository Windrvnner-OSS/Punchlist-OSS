// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { pageKeyFor } from '../../src/app/conversations';
import { fail, ok, type Result } from '../../src/domain/result';
import type { DraftRef, PageView } from '../../src/ports';
import { deal, make } from './conversationsKit';
import { deferred } from '../desktop/hostLifecycleHarness';

test('an uncited draft opens and retries at the first page', async () => {
  const page = vi.fn()
    .mockResolvedValueOnce(fail({ kind: 'notFound', message: 'Page missing' }))
    .mockResolvedValue(ok({ kind: 'pdf', url: 'opaque-page-token', page: 1 } satisfies PageView));
  const { store } = make({ docs: { page } });
  const dealId = await deal(store);
  const input = { dealId, doc: 'Draft.pdf', docId: 'doc-id', loc: '' };
  const key = pageKeyFor(dealId, input);
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    await session.dispatch({ name: 'OpenCitedPage', input });
    expect(store.get().pages[key]).toMatchObject({ kind: 'missing' });
    expect(await session.dispatch({ name: 'RetryCitedPage', input })).toMatchObject({ ok: true });
    expect(store.get().pages[key]).toEqual({ kind: 'pdf', url: 'opaque-page-token', page: 1 });
    expect(page.mock.calls).toEqual(Array.from({ length: 2 }, () => [
      dealId, { doc: input.doc, docId: input.docId }, '',
    ]));
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

test('document draft reads join and retry a refused read without caching empty results', async () => {
  const drafts = vi.fn()
    .mockResolvedValueOnce(fail({ kind: 'failed', message: 'Could not read drafts' }))
    .mockResolvedValue(ok([]));
  const { store } = make({ docs: { drafts } });
  const dealId = await deal(store);
  const docId = 'doc-id';
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  const request = { name: 'LoadDocumentDrafts', input: { dealId, docId } };
  try {
    const [first, joined] = await Promise.all([session.dispatch(request), session.dispatch(request)]);
    expect(first).toMatchObject({ ok: false, error: { message: 'Could not read drafts' } });
    expect(joined).toEqual(first);
    expect(drafts).toHaveBeenCalledExactlyOnceWith(dealId, docId);
    expect(store.get().drafts[`${dealId}|${docId}`]).toBeUndefined();
    expect(await session.dispatch(request)).toMatchObject({ ok: true });
    expect(store.get().drafts[`${dealId}|${docId}`]).toEqual([]);
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

test('audit failures are retryable through the window session', async () => {
  const { store, repo } = make();
  const recordId = await deal(store);
  const audit = vi.spyOn(repo, 'audit')
    .mockResolvedValueOnce(fail({ kind: 'failed', message: 'Audit unavailable' }))
    .mockResolvedValue(ok([]));
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  const request = { name: 'LoadAudit', input: { recordId } };
  try {
    expect(await session.dispatch(request)).toMatchObject({ ok: false, error: { message: 'Audit unavailable' } });
    expect(store.get().audit[recordId]).toBeUndefined();
    expect(await session.dispatch(request)).toMatchObject({ ok: true });
    expect(store.get().audit[recordId]).toEqual([]);
  } finally {
    session.dispose();
    await store.quiesce();
    audit.mockRestore();
  }
});

test('a non-missing page refusal remains retryable at its original key', async () => {
  const page = vi.fn().mockResolvedValue(fail({ kind: 'unreachable', message: 'Page unavailable' }));
  const { store } = make({ docs: { page } });
  const dealId = await deal(store);
  const input = { dealId, doc: 'Draft.pdf', docId: 'doc-id', loc: 'p. 1' };
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    await session.dispatch({ name: 'OpenCitedPage', input });
    expect(store.get().pages[pageKeyFor(dealId, input)]).toMatchObject({ kind: 'failed' });
    await session.dispatch({ name: 'RetryCitedPage', input });
    expect(page).toHaveBeenCalledTimes(2);
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

test('indexing invalidates pending drafts without allowing an old result to replace the current cache', async () => {
  const old = deferred<Result<DraftRef[]>>();
  const entered = deferred<void>();
  const drafts = vi.fn().mockImplementationOnce(() => {
    entered.resolve();
    return old.promise;
  }).mockResolvedValue(ok([]));
  const { store } = make({ docs: { drafts } });
  const dealId = await deal(store);
  const docId = 'doc-id';
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    const request = { name: 'LoadDocumentDrafts', input: { dealId, docId } };
    const first = session.dispatch(request);
    await entered.promise;
    store.forgetDrafts(dealId);
    expect(await session.dispatch(request)).toMatchObject({ ok: true });
    const current = store.get().drafts[`${dealId}|${docId}`];
    expect(current).toEqual([]);
    old.resolve(ok([]));
    expect(await first).toMatchObject({ ok: false, error: { kind: 'conflict' } });
    expect(store.get().drafts[`${dealId}|${docId}`]).toBe(current);
  } finally {
    old.resolve(ok([]));
    session.dispose();
    await store.quiesce();
  }
});
