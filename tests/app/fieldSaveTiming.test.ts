// @vitest-environment node
// When a typed field saves (#953): the app waits for a pause in typing, and flushes or cancels that wait when the
// field is left. The field only reports its events.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryLocal } from '../../src/adapters/local';
import type { FieldCommit, FieldComposition, FieldInput } from '../../src/app/fieldSave';
import { portfolioQuestions } from '../fixtures/portfolioQuestions';

const DEBOUNCE = 500;
const original = 'Provide the executed agreement with all amendments.';

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const kept = await import('../../src/app/keptText');
  kept.initializeKeptText(new MemoryLocal());
});
afterEach(() => vi.useRealTimers());

async function field(key?: string) {
  const { FieldSave } = await import('../../src/app/fieldSave');
  let text = original;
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
  const save = new FieldSave({ value: original, rev: 1 }, key, undefined, input);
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
  return { save, sent, commit, type, compose };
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

it.each([false, true])('only writes a mounted field checkpoint again when the draft changes (moved: %s)', async (
  moved,
) => {
  const { save, type } = await field('deal-name:checkpoint');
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

it('refuses replacement before native publication if a completing field changes the saved checkpoint', async () => {
  const { bindFolderRuntime, replaceWindowFolder } = await import('../../src/app/folderReplacement');
  const { flushFieldDrafts, pendingFieldSaves, registerFieldExit } = await import('../../src/app/fieldDrafts');
  const { make } = await import('./dealKit');
  const { fail, ok } = await import('../../src/domain/result');
  const { gate } = await import('../fixtures/gate');
  const { store } = make();
  const { save, type } = await field('deal-name:checkpoint');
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
