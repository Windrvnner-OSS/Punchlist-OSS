// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { pageKeyFor } from '../../src/app/conversations';
import { fail, ok } from '../../src/domain/result';
import type { PageView } from '../../src/ports';
import { deal, make } from './conversationsKit';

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

