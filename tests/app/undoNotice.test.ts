// A notice's Undo (#957): what becomes of the notice when the Undo cannot run, for each failure kind and sign-in state,
// timed with stand-in failures and fake timers.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { windowCatalog } from '../../src/app/windowCatalog';
import { Store } from '../../src/app/store';
import { memRepo, disk, refuse, toAQuestion } from '../adapters/memRepo';
import { mockAi, mockDocuments, mockSession } from '../../src/adapters/mocks';
import { csvCodec } from '../../src/adapters/spreadsheet';
import { MemoryLocal } from '../../src/adapters/local';
import { fail, ok, rejected, type Failure } from '../../src/domain/result';
import { keepUntilSignedIn, latestUndoNotice, shownNotices, undoFromNotice } from '../../src/app/undoNotice';
import { CreateDeal } from '../../src/app/commands/deals';
import { CreateQuestion, DeleteQuestion } from '../../src/app/commands/questions';


const clock = { now: () => new Date(Date.UTC(2026, 10, 17, 10)).toISOString() };
let seq = 0;
const ids = { next: (prefix: string) => `${prefix}_01HZZZZZZZZZZZZZZZZ${String(seq++).padStart(7, '0')}` };
const SIGNED_OUT = 'Sign in to Intelligence to make changes';
const TEXT = 'Question deleted ·';

function makeStore(kv = disk()) {
  const opts = { latency: [0, 0] as [number, number] };
  return new Store({
    repo: memRepo(clock.now, kv), ai: mockAi(opts), docs: mockDocuments(opts),
    fs: { pickFolders: null, pathFor: null, save: async () => ({ ok: true as const, value: 'saved' as const }) },
    sheets: csvCodec, session: mockSession(opts), local: new MemoryLocal(), clock, ids,
  });
}

/** A store whose Undo gives back `outcome` and whose sign-in reads `signedOut`, with one Undo notice showing. */
function noticeShowing(outcome: Failure | null, signedOut = false) {
  const store = makeStore();
  vi.spyOn(store, 'readOnly').mockReturnValue(signedOut ? SIGNED_OUT : null);
  const window = windowCatalog(store);
  const undo = vi.fn(async (opId: string) =>
    outcome ? fail(outcome) : ok({ kind: 'command' as const, opId }));
  const catalog = {
    ...window,
    dispatch: (request: Parameters<typeof window.dispatch>[0]) => request.name === 'Undo'
      ? undo((request.input as { opId: string }).opId) : window.dispatch(request),
  };
  const action = { label: 'Undo', opId: 'op_1' };
  const id = store.toast(TEXT, 'done', action);
  return { store, undo, catalog, notice: { id, text: TEXT, glyph: 'done' as const, action } };
}
const shown = (store: Store) => store.get().ui.toasts
  .map((t) => ({ text: t.text, sticky: t.sticky, action: t.action }));

describe('a notice\'s Undo', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('signed out: says so, and the notice comes back with its Undo to stay past the usual time', async () => {
    vi.useFakeTimers();
    const { store, undo, catalog, notice } = noticeShowing(null, true);
    await undoFromNotice(store, notice, catalog);
    expect(undo).not.toHaveBeenCalled();
    expect(shown(store)).toEqual([
      { text: SIGNED_OUT, sticky: false, action: undefined },
      { text: TEXT, sticky: true, action: notice.action },
    ]);
    vi.advanceTimersByTime(Store.TOAST_MS + 1);
    expect(shown(store)).toEqual([{ text: TEXT, sticky: true, action: notice.action }]);
  });

  for (const kind of ['storageFull', 'unreachable'] as const) {
    it(`a refusal that can clear (${kind}) puts the notice back with its Undo for the usual time`, async () => {
      vi.useFakeTimers();
      const { store, undo, catalog, notice } = noticeShowing({ kind, message: 'Refused' });
      await undoFromNotice(store, notice, catalog);
      expect(undo).toHaveBeenCalledWith('op_1');
      expect(shown(store)).toEqual([{ text: TEXT, sticky: false, action: notice.action }]);
      vi.advanceTimersByTime(Store.TOAST_MS - 1);
      expect(shown(store)).toHaveLength(1);
      vi.advanceTimersByTime(2);
      expect(shown(store)).toEqual([]);
    });
  }

  it('a refusal for good leaves the notice gone', async () => {
    const { store, catalog, notice } = noticeShowing(rejected('Already changed'));
    await undoFromNotice(store, notice, catalog);
    expect(shown(store)).toEqual([]);
  });

  it('a done Undo leaves the notice gone', async () => {
    const { store, catalog, notice } = noticeShowing(null);
    await undoFromNotice(store, notice, catalog);
    expect(shown(store)).toEqual([]);
  });

  it('signed in, keeping until sign-in does nothing', () => {
    const { store } = noticeShowing(null);
    const action = { label: 'Retry', intentId: 'retry' };
    expect(keepUntilSignedIn(store, 'Couldn’t save ·', 'warn', action)).toBe(false);
    expect(shown(store)).toHaveLength(1);
  });

  it('a failed save\'s Retry pressed while signed out keeps its notice the same way', async () => {
    const kv = disk();
    const store = makeStore(kv);
    await store.boot();
    await store.dispatch(CreateDeal, { name: 'Datum', folders: [] });
    const dealId = Object.keys(store.get().deals)[0];
    await store.dispatch(CreateQuestion, { dealId, text: 'Is the lease assignable?' });
    const questionId = Object.keys(store.get().questions)[0];
    refuse(kv.shared, toAQuestion, () => new Error('The network path was not found'));
    await store.dispatch(DeleteQuestion, { dealId, questionId });
    const failed = store.get().ui.toasts.find((t) => t.text === 'Couldn’t save ·');
    vi.spyOn(store, 'readOnly').mockReturnValue(SIGNED_OUT);
    vi.useFakeTimers();
    const window = windowCatalog(store);
    const result = await window.dispatch({ name: 'RunNotice', input: { intentId: failed?.action?.intentId } });
    expect(result).toMatchObject({ ok: false, error: { kind: 'rejected', reason: 'signedOut' } });
    await window.dispatch({ name: 'DismissNotice', input: { noticeId: failed!.id } });
    expect(shown(store).filter((t) => t.text !== 'Couldn’t save ·').map((t) => t.text)).toContain(SIGNED_OUT);
    vi.advanceTimersByTime(Store.TOAST_MS + 1);
    const kept = shown(store).filter((t) => t.text === 'Couldn’t save ·');
    const retry = { label: 'Retry', intentId: failed!.action!.intentId };
    expect(kept).toEqual([{ text: 'Couldn’t save ·', sticky: true, action: retry }]);
  });
});

it('shows the newest three notices in stack order when sticky notices overflow', () => {
  const store = makeStore();
  store.toast('First sticky', 'warn', undefined, true);
  store.toast('Second sticky', 'warn', undefined, true);
  const third = store.toast('Third sticky', 'warn', undefined, true);
  const fourth = store.toast('Fourth sticky', 'warn', undefined, true);
  const ordinary = store.toast('New ordinary', 'done');
  expect(shownNotices(store.get().ui).map((notice) => notice.id)).toEqual([third, fourth, ordinary]);
  store.dismissToast(ordinary);
});

it('uses the newest Undo and skips a newer Retry action', () => {
  const store = makeStore();
  store.toast('First undoable', 'done', { label: 'Undo', opId: 'op_1' }, true);
  const latest = store.toast('Latest undoable', 'done', { label: 'Undo', opId: 'op_2' }, true);
  const retry = store.toast('Retry only', 'warn', { label: 'Retry', intentId: 'retry' });
  expect(latestUndoNotice(store.get().ui)?.id).toBe(latest);
  store.dismissToast(retry);
});

it('has no Undo when the remaining notices are actionless or offer Retry alone', () => {
  const store = makeStore();
  store.toast('Reminder', 'warn', undefined, true);
  store.toast('Retry only', 'warn', { label: 'Retry', intentId: 'retry' }, true);
  expect(latestUndoNotice(store.get().ui)).toBeUndefined();
});
