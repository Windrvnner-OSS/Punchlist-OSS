// @vitest-environment node
// When a typed field saves (#953): the app waits for a pause in typing, and flushes or cancels that wait when the
// field is left. The field only reports its events.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import type { Store } from '../../src/app/store';
import type { FieldCommit, FieldComposition, FieldInput } from '../../src/app/fieldSave';
import { fail } from '../../src/domain/result';
import { KEPT_TEXT_KEY } from '../../src/ports';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';

const DEBOUNCE = 500;
const original = 'Provide the executed agreement with all amendments.';

let storage: MemoryLocal;

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const kept = await import('../../src/app/keptText');
  storage = new MemoryLocal();
  kept.initializeKeptText(storage);
});
afterEach(() => vi.useRealTimers());

async function field(keep?: string, withStore = true, given?: Store) {
  const { FieldSave } = await import('../../src/app/fieldSave');
  const { restoreFieldDraft } = await import('../../src/app/fieldDrafts');
  const restored = restoreFieldDraft(keep, original);
  let text = restored?.text ?? original;
  let composition: FieldComposition = 'idle';
  const input: FieldInput = {
    text: () => text,
    composition: () => composition,
    partial: () => false,
    partialNow: () => false,
    focused: () => true,
    locked: () => false,
    markPartial: () => {},
    replaceText: (value) => { text = value; },
    adoptBase: () => {},
    landedEntryText: () => {},
    show: () => {},
  };
  const toast = vi.fn();
  const store = withStore ? given ?? { toast } as unknown as Store : undefined;
  const save = new FieldSave({ value: original, rev: 1 }, keep, restored, input, store);
  const sent: string[] = [];
  const commit: FieldCommit = async (value) => {
    sent.push(value);
    return { ok: true };
  };
  const type = (value: string) => {
    text = value;
    save.typed(value, commit, DEBOUNCE);
  };
  const compose = (next: FieldComposition) => { composition = next; };
  const edit = (value: string) => { text = value; };   // a change no typing event has reported yet
  return { save, sent, commit, type, compose, restored, toast, edit };
}

describe('typing in a field', () => {
  it('saves once, the moment after the last keystroke of a long edit', async () => {
    const { sent, type } = await field();
    const words = portfolioQuestions()[7].split(' ');
    for (let at = 1; at <= words.length; at++) {
      type(words.slice(0, at).join(' '));
      await vi.advanceTimersByTimeAsync(DEBOUNCE - 1);
    }
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([words.join(' ')]);
    await vi.runAllTimersAsync();
    expect(sent).toHaveLength(1);
  });

  it('does not wait to save provisional text while an input method composes', async () => {
    const { sent, type, compose } = await field();
    compose('active');
    type('けいやく');
    await vi.runAllTimersAsync();
    expect(sent).toEqual([]);
  });

  it('does not wait to save while the field shows Changed elsewhere', async () => {
    const { save, sent, type } = await field();
    type('Typed before the peer edit');
    save.receive({ value: 'A peer edit', rev: 2 });
    type('Typed after the peer edit');
    await vi.runAllTimersAsync();
    expect(sent).toEqual([]);
  });
});

describe('leaving a field', () => {
  it('flushes a pending save once when the page hides, and nothing when none is pending', async () => {
    const { save, sent, commit, type } = await field();
    save.leave(commit);
    expect(sent).toEqual([]);
    type('Provide the executed credit agreement.');
    save.leave(commit);
    await vi.runAllTimersAsync();
    expect(sent).toEqual(['Provide the executed credit agreement.']);
  });

  it('saves on blur at once and not again when the wait would have ended', async () => {
    const { save, sent, commit, type } = await field();
    type('Provide the executed credit agreement.');
    save.blur(commit, false);
    await vi.runAllTimersAsync();
    expect(sent).toEqual(['Provide the executed credit agreement.']);
  });

  it('cancels the wait on blur when text not saved on entry is unchanged, leaving it for Retry', async () => {
    const { save, sent, commit, type } = await field();
    type('Not saved on entry');
    save.blur(commit, true);
    await vi.runAllTimersAsync();
    expect(sent).toEqual([]);
  });

  it('sends a pending save once when the field goes away', async () => {
    const { save, sent, commit, type } = await field();
    type('Provide the executed credit agreement.');
    save.unmount(commit);
    await vi.runAllTimersAsync();
    expect(sent).toEqual(['Provide the executed credit agreement.']);
  });

  it('stops a waiting save when asked, and says whether one was waiting', async () => {
    const { save, sent, type } = await field();
    type('Provide the executed credit agreement.');
    expect(save.stopTimer()).toBe(true);
    expect(save.stopTimer()).toBe(false);
    await vi.runAllTimersAsync();
    expect(sent).toEqual([]);
  });
});

it('checkpoints held IME text while an older field write is pending and refused', async () => {
  const key = 'q_test:response';
  const { save, type, compose, sent } = await field(key);
  let refuse!: (result: Awaited<ReturnType<FieldCommit>>) => void;
  const pending = save.save('First edit', () => new Promise((resolve) => { refuse = resolve; }));
  compose('active');
  type('契約');
  const { readKeptDraft, flushKeptDrafts } = await import('../../src/app/keptText');
  const latest = { text: '契約', base: original, rev: 1 };
  flushKeptDrafts();
  expect(readKeptDraft(storage.read(KEPT_TEXT_KEY), 'edit-field', key)).toEqual(latest);
  refuse({ ok: false });
  await pending;
  await vi.runAllTimersAsync();
  expect(sent).toEqual([]);

  vi.resetModules();
  const { initializeKeptText } = await import('../../src/app/keptText');
  initializeKeptText(storage);
  const reopened = await field(key);
  expect(reopened.restored).toEqual(latest);
  const resume = vi.fn(reopened.commit);
  await reopened.save.save(latest.text, resume);
  expect(resume).toHaveBeenCalledExactlyOnceWith(latest.text, latest.base);
});

it('keeps newer field text over the revision acknowledged by an older write', async () => {
  const key = 'q_test:response';
  const { save, type, commit, sent } = await field(key);
  let land!: (result: Awaited<ReturnType<FieldCommit>>) => void;
  type('First edit');
  const pending = save.save('First edit', () => new Promise((resolve) => { land = resolve; }));
  type('Second edit');
  save.receive({ value: 'First edit', rev: 2 });
  land({ ok: true });
  await pending;
  const { readKeptDraft, flushKeptDrafts } = await import('../../src/app/keptText');
  flushKeptDrafts();
  expect(readKeptDraft(storage.read(KEPT_TEXT_KEY), 'edit-field', key)).toEqual({
    text: 'Second edit', base: 'First edit', rev: 2,
  });
  await save.save('Second edit', commit);
  await vi.runAllTimersAsync();
  expect(sent).toEqual(['Second edit']);
  expect(readKeptDraft(storage.read(KEPT_TEXT_KEY), 'edit-field', key)).toBeUndefined();
});

it('settles a normalized save when unchanged text was captured again while leaving', async () => {
  const key = 'q_test:response';
  const { save, type, commit } = await field(key);
  const typed = '  Updated response';
  let land!: (result: Awaited<ReturnType<FieldCommit>>) => void;
  type(typed);
  await vi.advanceTimersByTimeAsync(400);
  const pending = save.save(typed, () => new Promise((resolve) => { land = resolve; }));
  save.leave(commit);
  save.receive({ value: 'Updated response', rev: 2 });
  land({ ok: true });
  await pending;
  const { readKeptDraft } = await import('../../src/app/keptText');
  expect(readKeptDraft(storage.read(KEPT_TEXT_KEY), 'edit-field', key)).toBeUndefined();
});

it('persists the latest field draft immediately when its record write is refused', async () => {
  const key = 'q_test:response';
  const { save, type } = await field(key);
  const { readKeptDraft } = await import('../../src/app/keptText');
  type('Revised response');
  await save.save('Revised response', async () => ({ ok: false }));
  expect(readKeptDraft(storage.read(KEPT_TEXT_KEY), 'edit-field', key)).toEqual({
    text: 'Revised response', base: original, rev: 1,
  });
});

it('reports a refused durable field checkpoint and retries after the delayed write has failed', async () => {
  const key = 'q_test:response';
  const { save, type, toast } = await field(key);
  const { readKeptDraft } = await import('../../src/app/keptText');
  const refusal = fail({ kind: 'storageFull', message: 'Disk full' });
  vi.spyOn(storage, 'write').mockReturnValueOnce(refusal).mockReturnValueOnce(refusal);
  type('Revised response');
  let refuse!: (result: Awaited<ReturnType<FieldCommit>>) => void;
  const pending = save.save('Revised response', () => new Promise((resolve) => { refuse = resolve; }));
  await vi.advanceTimersByTimeAsync(400);
  refuse({ ok: false });
  await pending;
  await vi.advanceTimersByTimeAsync(0); // the refused checkpoint reports once its catalog dispatch settles
  expect.soft(toast).toHaveBeenCalledWith(expect.stringContaining('Disk full'), 'warn');
  expect(readKeptDraft(storage.read(KEPT_TEXT_KEY), 'edit-field', key)).toBeUndefined();
  await vi.advanceTimersByTimeAsync(400);
  expect(readKeptDraft(storage.read(KEPT_TEXT_KEY), 'edit-field', key)).toEqual({
    text: 'Revised response', base: original, rev: 1,
  });
});

it.each([false, true])('only writes a mounted field checkpoint again when the draft changes (moved: %s)', async (
  moved,
) => {
  const { save, type } = await field('deal-name:checkpoint', false);
  const { flushKeptDrafts, renameKept } = await import('../../src/app/keptText');
  if (moved) {
    const { staleKept } = await import('../../src/app/fieldDrafts');
    renameKept({ checkpoint: 'copy' }, staleKept);
  }
  const { fail } = await import('../../src/domain/result');
  type('Unsaved name');
  save.keepCurrent();
  expect(flushKeptDrafts()).toBe(true);
  const write = vi.spyOn(MemoryLocal.prototype, 'write')
    .mockReturnValue(fail({ kind: 'storageFull', message: 'Checkpoint refused' }));
  try {
    save.keepCurrent();
    expect(flushKeptDrafts()).toBe(true);
    expect(write).not.toHaveBeenCalled();
    type('Newer unsaved name');
    save.keepCurrent();
    expect(flushKeptDrafts()).toBe(false);
  } finally {
    write.mockRestore();
  }
});

it('keeps a mounted field changed without typing when the folder is being replaced', async () => {
  const { bindFolderRuntime, replaceWindowFolder } = await import('../../src/app/folderReplacement');
  const { flushFieldDrafts, registerFieldExit } = await import('../../src/app/fieldDrafts');
  const { make } = await import('./dealKit');
  const { ok } = await import('../../src/domain/result');
  const { store } = make();
  const key = 'q_test:response';
  const { save, edit } = await field(key, true, store);
  const stop = registerFieldExit(() => save.keepCurrent());
  bindFolderRuntime(store, {
    active: () => true, freeze: () => {}, checkpoint: flushFieldDrafts, pendingFields: () => [],
  });
  try {
    edit('Changed before the folder moved');
    const { readKeptDraft, flushKeptDrafts } = await import('../../src/app/keptText');
    expect(await replaceWindowFolder(store, async () => ok(undefined))).toMatchObject({ ok: true });
    flushKeptDrafts();
    expect(readKeptDraft(storage.read(KEPT_TEXT_KEY), 'edit-field', key)).toEqual({
      text: 'Changed before the folder moved', base: original, rev: 1,
    });
  } finally {
    stop();
  }
});

it('refuses replacement before native publication if a completing field changes the saved checkpoint', async () => {
  const { bindFolderRuntime, replaceWindowFolder } = await import('../../src/app/folderReplacement');
  const { flushFieldDrafts, pendingFieldSaves, registerFieldExit } = await import('../../src/app/fieldDrafts');
  const { make } = await import('./dealKit');
  const { fail, ok } = await import('../../src/domain/result');
  const { gate } = await import('../fixtures/gate');
  const { store } = make();
  const { save, type } = await field('deal-name:checkpoint', true, store);
  const receipt = gate<{ ok: true }>();
  const stop = registerFieldExit(() => save.keepCurrent());
  const freeze = vi.fn();
  bindFolderRuntime(store, {
    active: () => true, freeze, checkpoint: flushFieldDrafts, pendingFields: pendingFieldSaves,
  });
  const persist = MemoryLocal.prototype.write;
  const write = vi.spyOn(MemoryLocal.prototype, 'write').mockImplementationOnce(persist)
    .mockReturnValue(fail({ kind: 'storageFull', message: 'Checkpoint refused' }));
  const use = vi.fn(async () => ok(undefined));
  try {
    const text = 'Edited and already saving';
    type(text);
    const writing = save.save(text, () => receipt.promise);
    const replacing = replaceWindowFolder(store, use);
    save.receive({ value: text, rev: 2 });
    receipt.resolve({ ok: true });
    await writing;
    expect(await replacing).toMatchObject({ ok: false });
    expect(freeze.mock.calls).toEqual([[true], [false]]);
    expect(use).not.toHaveBeenCalled();
  } finally {
    stop();
    write.mockRestore();
  }
});

it('finalizes composition at zero delay and cancels a superseded or retired callback', async () => {
  const { deferCompositionEnd } = await import('../../src/app/editorPresentationTime');
  const { make } = await import('./dealKit');
  const { store } = make();
  const finish = vi.fn();
  deferCompositionEnd(store, finish)();
  deferCompositionEnd(store, finish);
  expect(finish).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(0);
  expect(finish).toHaveBeenCalledTimes(1);
  deferCompositionEnd(store, finish);
  store.dispose();
  await vi.advanceTimersByTimeAsync(1);
  expect(finish).toHaveBeenCalledTimes(1);
});

it('ticks research once per second until cleanup or Store retirement', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { watchResearchElapsed } = await import('../../src/app/editorPresentationTime');
  const { make } = await import('./dealKit');
  const { store } = make();
  const tick = vi.fn();
  const stop = watchResearchElapsed(store, tick);
  await vi.advanceTimersByTimeAsync(999);
  expect(tick).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1001);
  expect(tick).toHaveBeenCalledTimes(2);
  stop();
  await vi.advanceTimersByTimeAsync(1000);
  expect(tick).toHaveBeenCalledTimes(2);
  watchResearchElapsed(store, tick);
  store.dispose();
  await vi.advanceTimersByTimeAsync(1000);
  expect(tick).toHaveBeenCalledTimes(2);
});
