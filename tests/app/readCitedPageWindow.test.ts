// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { pageKeyFor } from '../../src/app/conversations';
import { fail, ok } from '../../src/domain/result';
import type { PageView } from '../../src/ports';
import { deal, make } from './conversationsKit';
import { deferred } from '../desktop/hostLifecycleHarness';

const read = (dealId: string, loc = '') => ({ dealId, doc: 'Draft.pdf', docId: 'doc-id', loc });

test('the window reads an uncited draft at its first page through the public ReadCitedPage', async () => {
  const view = { kind: 'pdf', url: 'opaque-page-token', page: 1 } satisfies PageView;
  const page = vi.fn().mockResolvedValue(ok(view));
  const { store } = make({ docs: { page } });
  const dealId = await deal(store);
  const input = read(dealId);
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    expect(await session.dispatch({ name: 'ReadCitedPage', input })).toMatchObject({ ok: true });
    expect(store.get().pages[pageKeyFor(dealId, input)]).toEqual(view);
    expect(page).toHaveBeenCalledExactlyOnceWith(dealId, { doc: input.doc, docId: input.docId }, '');
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

test('a page that is missing or refused is kept as such and read again by the next ReadCitedPage', async () => {
  const page = vi.fn()
    .mockResolvedValueOnce(fail({ kind: 'notFound', message: 'Page missing' }))
    .mockResolvedValueOnce(fail({ kind: 'unreachable', message: 'Page unavailable' }))
    .mockResolvedValue(ok({ kind: 'pdf', url: 'opaque-page-token', page: 1 } satisfies PageView));
  const { store } = make({ docs: { page } });
  const dealId = await deal(store);
  const input = read(dealId, 'p. 1');
  const key = pageKeyFor(dealId, input);
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    await session.dispatch({ name: 'ReadCitedPage', input });
    expect(store.get().pages[key]).toEqual({ kind: 'missing', message: 'Page missing' });
    await session.dispatch({ name: 'ReadCitedPage', input });
    expect(store.get().pages[key]).toEqual({ kind: 'failed', message: 'Page unavailable' });
    expect(await session.dispatch({ name: 'ReadCitedPage', input })).toMatchObject({ ok: true });
    expect(store.get().pages[key]).toEqual({ kind: 'pdf', url: 'opaque-page-token', page: 1 });
    expect(page).toHaveBeenCalledTimes(3);
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

test('two reads of the same page at once share one read of the document', async () => {
  const release = deferred<void>();
  const page = vi.fn(async () => {
    await release.promise;
    return ok({ kind: 'pdf', url: 'opaque-page-token', page: 2 } satisfies PageView);
  });
  const { store } = make({ docs: { page } });
  const dealId = await deal(store);
  const input = read(dealId, 'p. 2');
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    const first = session.dispatch({ name: 'ReadCitedPage', input });
    const second = session.dispatch({ name: 'ReadCitedPage', input });
    release.resolve();
    expect(await Promise.all([first, second])).toMatchObject([{ ok: true }, { ok: true }]);
    expect(page).toHaveBeenCalledTimes(1);
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

test('a retry shows the page as loading until the read settles', async () => {
  const release = deferred<void>();
  const page = vi.fn()
    .mockResolvedValueOnce(fail({ kind: 'notFound', message: 'Page missing' }))
    .mockImplementationOnce(async () => {
      await release.promise;
      return ok({ kind: 'pdf', url: 'opaque-page-token', page: 1 } satisfies PageView);
    });
  const { store } = make({ docs: { page } });
  const dealId = await deal(store);
  const input = read(dealId, 'p. 1');
  const key = pageKeyFor(dealId, input);
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    await session.dispatch({ name: 'ReadCitedPage', input });
    const retry = session.dispatch({ name: 'ReadCitedPage', input });
    await vi.waitFor(() => expect(store.get().pages[key]).toBe('loading'));
    release.resolve();
    await retry;
    expect(store.get().pages[key]).toMatchObject({ kind: 'pdf' });
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

test('reading a page again keeps the page the window already shows when the new read fails', async () => {
  const shown = { kind: 'pdf', url: 'opaque-page-token', page: 1 } satisfies PageView;
  const page = vi.fn()
    .mockResolvedValueOnce(ok(shown))
    .mockResolvedValueOnce(fail({ kind: 'notFound', message: 'Page missing' }));
  const { store } = make({ docs: { page } });
  const dealId = await deal(store);
  const input = read(dealId, 'p. 1');
  const key = pageKeyFor(dealId, input);
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  try {
    await session.dispatch({ name: 'ReadCitedPage', input });
    const again = await session.dispatch({ name: 'ReadCitedPage', input });
    expect(again).toMatchObject({ ok: false });
    expect(store.get().pages[key]).toEqual(shown);
  } finally {
    session.dispose();
    await store.quiesce();
  }
});
