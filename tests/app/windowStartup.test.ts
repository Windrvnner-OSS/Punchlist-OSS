// @vitest-environment node
import { beforeAll, expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { make } from './conversationsKit';
import { initializeKeptText } from '../../src/app/keptText';
import { dispatchWindowStartup, type WindowStartupRequest } from '../../src/app/windowStartup';
beforeAll(() => initializeKeptText(make().local));

test('unattended window startup is idempotent and releases its subscriptions on retirement', async () => {
  const { store } = make();
  const subscribe = vi.spyOn(store, 'subscribe');
  const session = createCatalogSession(store, { kind: 'desktop', window: true });
  const request = { name: 'StartWindowUnattended', input: {} };
  try {
    expect(await session.dispatch(request)).toMatchObject({ ok: true, value: { kind: 'action' } });
    expect(subscribe.mock.calls.length).toBeGreaterThan(0);
    const installed = subscribe.mock.calls.length;
    expect(await session.dispatch(request)).toMatchObject({ ok: true });
    expect(subscribe).toHaveBeenCalledTimes(installed);
    session.dispose();
    expect(await session.dispatch(request)).toMatchObject({ ok: false });
  } finally {
    session.dispose();
    await store.quiesce();
  }
});

test.each(['StartKeepingWindowDrafts', 'StartWindowUnattended'])(
  '%s installs again for a successor session after disposal',
  async (name) => {
    const { store } = make();
    const subscribe = vi.spyOn(store, 'subscribe');
    const first = createCatalogSession(store, { kind: 'desktop', window: true });
    const successor = createCatalogSession(store, { kind: 'desktop', window: true });
    try {
      expect(await first.dispatch({ name, input: {} })).toMatchObject({ ok: true });
      first.dispose();
      subscribe.mockClear();
      expect(await successor.dispatch({ name, input: {} })).toMatchObject({ ok: true });
      expect(subscribe).toHaveBeenCalled();
    } finally {
      first.dispose();
      successor.dispose();
      await store.quiesce();
    }
  },
);

test('a successor can keep drafts when retirement interrupts the first installation', async () => {
  const { store } = make();
  const first = createCatalogSession(store, { kind: 'desktop', window: true });
  const successor = createCatalogSession(store, { kind: 'desktop', window: true });
  const request = { name: 'StartKeepingWindowDrafts', input: {} };
  try {
    const pending = first.dispatch(request);
    first.dispose();
    expect(await successor.dispatch(request)).toMatchObject({ ok: true });
    expect(await pending).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  } finally {
    first.dispose();
    successor.dispose();
    await store.quiesce();
  }
});

test('a refused draft installation can be retried on the same Store', async () => {
  const { store } = make();
  const request: WindowStartupRequest = { name: 'StartKeepingWindowDrafts', input: {} };
  const stops: Array<() => void> = [];
  const cleanup = (stop: () => void) => { stops.push(stop); };
  try {
    expect(await dispatchWindowStartup(store, request, cleanup, () => false)).toMatchObject({ ok: false });
    expect(await dispatchWindowStartup(store, request, cleanup, () => true)).toMatchObject({ ok: true });
  } finally {
    for (const stop of stops) stop();
    await store.quiesce();
  }
});
