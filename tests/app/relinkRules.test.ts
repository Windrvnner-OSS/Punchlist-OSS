// @vitest-environment node
// How many deals a relink row names (#1403).
import { describe, expect, it, vi } from 'vitest';
import { dealsNamed } from '../../src/app/relink';

const deals = (count: number) => Array.from({ length: count }, (_, i) => `Deal ${i}`);

describe('deals named on a relink row', () => {
  it.each([0, 1, 2, 3, 4, 5, 6, 10])('%i deals', (count) => {
    const list = deals(count);
    const expected = count > 4 ? `Deal 0, Deal 1, Deal 2 and ${count - 3} more` : list.join(', ');
    expect(dealsNamed(list)).toBe(expected);
  });
  it('names three of hundreds', () => expect(dealsNamed(deals(400))).toBe('Deal 0, Deal 1, Deal 2 and 397 more'));
});

it('refuses a placement after its deal folder has been removed (#1739)', async () => {
  const { pc } = await import('./pcs');
  const { createDealFromForm } = await import('../../src/app/dealSetup');
  const { RemoveFolder } = await import('../../src/app/commands/deals');
  const { windowCatalog } = await import('../../src/app/windowCatalog');
  const { ok } = await import('../../src/domain/result');
  const { store } = pc('Locate fixture', 'reviewer');
  await store.boot();
  const folder = { path: 'D:/Room', label: 'Room', files: 1, size: '0.1 GB' };
  const { deal } = await createDealFromForm(store, { name: 'Locate', folders: [folder], busy: false, error: '' });
  if (!deal) throw new Error('Expected a deal');
  const place = { dealId: deal.id, folder: folder.path, local: 'E:/Room' };
  const placeFolders = vi.spyOn(store.services.docs, 'placeFolders').mockResolvedValue(ok(1));
  const { dispatch } = windowCatalog(store);
  const located = [{ top: folder.path, picked: place.local, places: [place] }];
  store.ui({ locate: { located, busy: false, error: '' } });
  await store.dispatch(RemoveFolder, { dealId: deal.id, path: folder.path });
  const result = await dispatch({ name: 'UseLocatedFolders', input: {} });
  expect(result).toMatchObject({ ok: false, error: { kind: 'conflict' } });
  expect(placeFolders).not.toHaveBeenCalled();
});

it('does not open Locate when the window session retires before dispatch runs (#1739)', async () => {
  const { pc } = await import('./pcs');
  const { retireWindowCatalog, windowCatalog } = await import('../../src/app/windowCatalog');
  const { store } = pc('Retired Locate fixture', 'reviewer');
  await store.boot();
  const pending = windowCatalog(store).dispatch({ name: 'OpenLocateFolders', input: {} });
  retireWindowCatalog(store);
  expect(await pending).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(store.get().ui.locate).toBeNull();
});

it('keeps Locate requests private to the window catalog (#1739)', async () => {
  const { pc } = await import('./pcs');
  const { createCatalogSession } = await import('../../src/app/dispatchCatalog');
  const { store } = pc('Outside Locate fixture', 'reviewer');
  await store.boot();
  const outside = createCatalogSession(store, { kind: 'outside' });
  const result = await outside.dispatch({ name: 'OpenLocateFolders', input: {} });
  outside.dispose();
  expect(result).toMatchObject({ ok: false, error: { kind: 'notFound' } });
  expect(store.get().ui.locate).toBeNull();
});
