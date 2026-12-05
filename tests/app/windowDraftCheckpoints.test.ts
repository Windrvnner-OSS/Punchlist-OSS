// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import { createCatalogSession } from '../../src/app/dispatchCatalog';
import { flushKeptDrafts, initializeKeptText, readKeptDraft } from '../../src/app/keptText';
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

it('reports a refused durable checkpoint and keeps the staged text for the next flush', async () => {
  vi.useFakeTimers();
  const initial = { text: 'Wind', base: 'Prior name' };
  const latest = { ...initial, text: 'Example Portfolio' };
  await checkpointWindowDraft(store, { kind: 'rename', dealId, draft: initial });
  expect(flushKeptDrafts()).toBe(true);
  const refusal = fail({ kind: 'storageFull', message: 'Disk full' });
  const write = vi.spyOn(local, 'write').mockReturnValueOnce(refusal);
  try {
    const input = { kind: 'rename' as const, dealId, draft: latest, durable: true };
    const request = checkpointWindowDraft(store, input);
    await expect(request).resolves.toEqual(refusal);
    expect(saved('deal-name', dealId)).toEqual(initial);
    await vi.advanceTimersToNextTimerAsync();
    expect(saved('deal-name', dealId)).toEqual(latest);
  } finally {
    write.mockRestore();
    vi.useRealTimers();
  }
});

it('accepts a durable snapshot from a retired window session while refusing it outside the window', async () => {
  const window = createCatalogSession(store, { kind: 'desktop', window: true });
  const desktop = createCatalogSession(store, { kind: 'desktop' });
  const outside = createCatalogSession(store, { kind: 'outside' });
  const draft = { text: 'Late rename', base: 'Prior name' };
  const input = { kind: 'rename', dealId, draft, durable: true };
  const request = { name: 'CheckpointDraft', input };
  window.dispose();
  for (const peer of [desktop, outside]) {
    await expect(peer.dispatch(request)).resolves.toMatchObject({ ok: false });
    peer.dispose();
    await expect(peer.dispatch(request)).resolves.toMatchObject({ ok: false });
  }
  expect(saved('deal-name', dealId)).not.toEqual(draft);
  await expect(window.dispatch(request)).resolves.toMatchObject({ ok: true });
  expect(saved('deal-name', dealId)).toEqual(draft);
});
