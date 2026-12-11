// @vitest-environment node
import { processDeadlines } from '../setup/processDeadlines';
import { expect, test, vi } from 'vitest';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { noticeEffect } from '../../src/app/noticeIntents';
import { withCatalogHost } from './dispatchCatalogFixture';
import { processTimeout } from './hostLifecycleHarness';

const noticeTexts = async (session: ReturnType<typeof createCatalogSession>) => {
  const status = await session.dispatch({ name: 'AppStatus', input: {} });
  if (!status.ok || status.value.kind !== 'action') throw new Error('status failed');
  return (status.value.data as { notices: { id: number; text: string; action: unknown }[] }).notices;
};

test('a notice is dismissed by its number, and a kept one stays dismissed for the next start', async () => {
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const session = createCatalogSession(store);
    store.keepNotice({ text: 'Saved on this PC only', glyph: 'warn' });
    const [kept] = (await noticeTexts(session)).filter(({ text }) => text === 'Saved on this PC only');
    expect(await session.dispatch({ name: 'DismissNotice', input: { noticeId: kept.id } })).toMatchObject({ ok: true });
    expect((await noticeTexts(session)).map(({ text }) => text)).not.toContain('Saved on this PC only');
    expect(store.services.local.read('kept-notices')).toEqual([]);
    expect(await session.dispatch({ name: 'DismissNotice', input: { noticeId: kept.id } }))
      .toMatchObject({ ok: true });
    expect(await session.dispatch({ name: 'DismissNotice', input: { noticeId: 0 } }))
      .toMatchObject({ ok: false, error: { kind: 'invalid' } });
  });
}, processTimeout);

test('a notice action runs once by its intent id and is then gone', async () => {
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const session = createCatalogSession(store);
    let runs = 0;
    const action = noticeEffect(store, 'Retry now', 'local', () => { runs++; });
    store.toast('Could not start indexing', 'warn', action);
    const shown = (await noticeTexts(session)).find(({ text }) => text === 'Could not start indexing');
    expect(shown).toBeTruthy();
    const run = { name: 'RunNotice', input: { intentId: action.intentId } };
    expect(await session.dispatch(run)).toMatchObject({ ok: true });
    expect(runs).toBe(1);
    expect(await session.dispatch(run)).toMatchObject({ ok: false, error: { kind: 'notFound' } });
    expect(runs).toBe(1);
    expect(await session.dispatch({ name: 'RunNotice', input: { intentId: 'not-an-id' } }))
      .toMatchObject({ ok: false, error: { kind: 'invalid' } });
  });
}, processTimeout);

test('newer notices never push out an older one until it is dismissed or run', async () => {
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const session = createCatalogSession(store);
    let runs = 0;
    const action = noticeEffect(store, 'Retry now', 'local', () => { runs++; });
    store.toast('Could not start indexing', 'warn', action);
    for (const text of ['Saved one', 'Saved two', 'Saved three', 'Saved four']) store.toast(text, 'done');
    expect((await noticeTexts(session)).map(({ text }) => text)).toEqual([
      'Could not start indexing', 'Saved one', 'Saved two', 'Saved three', 'Saved four',
    ]);
    expect(await session.dispatch({ name: 'RunNotice', input: { intentId: action.intentId } }))
      .toMatchObject({ ok: true });
    expect(runs).toBe(1);
  });
}, processTimeout);

test('a notice whose action ran stays for its words but no longer offers the action', async () => {
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const session = createCatalogSession(store);
    const action = noticeEffect(store, 'Retry now', 'local', () => undefined);
    store.toast('Could not start indexing', 'warn', action);
    await session.dispatch({ name: 'RunNotice', input: { intentId: action.intentId } });
    const shown = (await noticeTexts(session)).find(({ text }) => text === 'Could not start indexing');
    expect(shown).toMatchObject({ action: null });
  });
}, processTimeout);

test('the host keeps every notice until it is dismissed, so a later command can still act on it', async () => {
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    store.toast('Could not start indexing', 'warn', noticeEffect(store, 'Retry now', 'local', () => undefined));
    expect(Reflect.get(store, 'toastTimers').size).toBe(0);
  });
}, processTimeout);

test('adding and dismissing a kept notice leaves unreadable sibling notices on disk', async () => {
  await withCatalogHost(async (host) => {
    const { store } = host.active()!;
    const session = createCatalogSession(store);
    const damaged = { text: 'Earlier notice', glyph: 'unreadable' };
    store.services.local.write('kept-notices', [damaged]);
    store.keepNotice({ text: 'New notice', glyph: 'warn' });
    const kept = (await noticeTexts(session)).find(({ text }) => text === 'New notice')!;
    expect(await session.dispatch({ name: 'DismissNotice', input: { noticeId: kept.id } })).toMatchObject({ ok: true });
    expect(store.services.local.read('kept-notices')).toEqual([damaged]);
  });
}, processTimeout);
vi.setConfig(processDeadlines('testTimeout'));
export const keepDefaultDeadlines = true;
