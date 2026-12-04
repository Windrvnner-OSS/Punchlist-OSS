// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { flushKeptDrafts, initializeKeptText, readKeptDraft } from '../../src/app/keptText';
import { NewDealDraftSession, keptNewDeal } from '../../src/app/newDealDraft';
import type { Store } from '../../src/app/store';
import { checkpointWindowDraft, windowCatalog } from '../../src/app/windowCatalog';
import type { DraftCheckpoint } from '../../src/app/windowDraftCheckpoints';
import { fail } from '../../src/domain/result';
import { KEPT_TEXT_KEY } from '../../src/ports';

const local = new MemoryLocal();
initializeKeptText(local);
const dealId = 'd_deal';
const store = { get: () => ({ deals: { [dealId]: {} } }), toast: vi.fn() } as unknown as Store;
const saved = (name: string, key: string) => readKeptDraft(local.read(KEPT_TEXT_KEY), name, key);

it('admits standalone draft snapshots only in the owning window', async () => {
  const rename = { text: 'New name', base: 'Prior name' };
  const finding = { title: 'Title', ws: 'Finance', body: 'Body', base: { title: 'Old', workstream: '', body: [] } };
  const cases: [DraftCheckpoint, string, string, unknown][] = [
    [{ kind: 'rename', dealId, draft: rename }, 'deal-name', dealId, rename],
    [{ kind: 'finding', findingId: 'f_finding', draft: finding }, 'finding-edit', 'f_finding', finding],
    [{ kind: 'composer', scope: { kind: 'deal', dealId }, text: 'Draft question' },
      'composer', `deal:${dealId}`, 'Draft question'],
  ];
  const cli = createCatalogSession(store, { kind: 'desktop' });
  expect(cli.describe().some((entry) => entry.name === 'CheckpointDraft')).toBe(false);
  for (const [input, map, key, value] of cases) {
    await expect(cli.dispatch({ name: 'CheckpointDraft', input })).resolves.toMatchObject({ ok: false });
    expect(saved(map, key)).toBeUndefined();
    const checkpoint = checkpointWindowDraft(store, input);
    await expect(checkpoint).resolves.toMatchObject({ ok: true });
    // The keeper saves after its short delay and on close; flushing stands in for either.
    expect(flushKeptDrafts()).toBe(true);
    expect(saved(map, key)).toEqual(value);
  }
  await expect(windowCatalog(store).dispatch({
    name: 'CheckpointDraft', input: { kind: 'rename', dealId, draft: null },
  })).resolves.toMatchObject({ ok: true });
  expect(flushKeptDrafts()).toBe(true);
  expect(saved('deal-name', dealId)).toBeUndefined();
});

it('keeps the newest snapshot in memory after a local storage refusal and persists it on retry', async () => {
  const session = new NewDealDraftSession(true, () => {});
  const submitted = { name: 'Wind', counterparty: 'Seller', folders: [] };
  const latest = { ...submitted, counterparty: 'Example Seller' };
  const checkpoint = (draft: ReturnType<typeof keptNewDeal>) =>
    checkpointWindowDraft(store, { kind: 'newDeal', draft });
  const initial = { ...submitted, path: '', reading: [] };
  await expect(checkpoint(initial)).resolves.toMatchObject({ ok: true });
  expect(flushKeptDrafts()).toBe(true);
  const write = vi.spyOn(local, 'write').mockReturnValueOnce(fail({ kind: 'storageFull', message: 'Disk full' }));
  session.settle(submitted, latest, 'D:\\Room', checkpoint);
  expect(keptNewDeal()).toMatchObject({ ...latest, path: 'D:\\Room' });
  expect(flushKeptDrafts()).toBe(false);
  expect(saved('new-deal', 'new')).toEqual(initial);
  await expect(checkpoint(keptNewDeal())).resolves.toMatchObject({ ok: true });
  expect(flushKeptDrafts()).toBe(true);
  expect(saved('new-deal', 'new')).toMatchObject({ ...latest, path: 'D:\\Room' });
  session.settle(latest, latest, '', checkpoint);
  expect(flushKeptDrafts()).toBe(true);
  expect(saved('new-deal', 'new')).toBeUndefined();
  write.mockRestore();
});

it('reports a refused durable checkpoint and keeps the staged text for the next flush', async () => {
  vi.useFakeTimers();
  const initial = { name: 'Wind', folders: [], path: '' };
  const latest = { ...initial, name: 'Example Portfolio' };
  await checkpointWindowDraft(store, { kind: 'newDeal', draft: initial });
  expect(flushKeptDrafts()).toBe(true);
  const refusal = fail({ kind: 'storageFull', message: 'Disk full' });
  const write = vi.spyOn(local, 'write').mockReturnValueOnce(refusal);
  try {
    const input = { kind: 'newDeal' as const, draft: latest, durable: true };
    const request = checkpointWindowDraft(store, input);
    expect(keptNewDeal()).toEqual(latest);
    await expect(request).resolves.toEqual(refusal);
    expect(saved('new-deal', 'new')).toEqual(initial);
    await vi.advanceTimersToNextTimerAsync();
    expect(saved('new-deal', 'new')).toEqual(latest);
  } finally {
    write.mockRestore();
    vi.useRealTimers();
  }
});

it('accepts a durable snapshot from a retired window session while refusing it outside the window', async () => {
  const window = createCatalogSession(store, { kind: 'desktop', window: true });
  const desktop = createCatalogSession(store, { kind: 'desktop' });
  const outside = createCatalogSession(store, { kind: 'outside' });
  const draft = { name: 'Late folder read', path: '', folders: [] };
  const input = { kind: 'newDeal', draft, durable: true };
  const request = { name: 'CheckpointDraft', input };
  window.dispose();
  for (const peer of [desktop, outside]) {
    await expect(peer.dispatch(request)).resolves.toMatchObject({ ok: false });
    peer.dispose();
    await expect(peer.dispatch(request)).resolves.toMatchObject({ ok: false });
  }
  expect(saved('new-deal', 'new')).not.toEqual(draft);
  await expect(window.dispatch(request)).resolves.toMatchObject({ ok: true });
  expect(saved('new-deal', 'new')).toEqual(draft);
});
