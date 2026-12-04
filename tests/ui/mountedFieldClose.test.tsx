// @vitest-environment jsdom
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { expect, it, vi } from 'vitest';
import { MemoryKeptImports } from '../../src/adapters/keptImports';
import { prepareWindowRuntime } from '../../src/app/windowRuntime';
import { windowCatalog } from '../../src/app/windowCatalog';
import { KEPT_TEXT_KEY } from '../../src/ports';
import { fail } from '../../src/domain/result';
import { installCloseGuard } from '../../src/shell/windowRuntime';
import { make } from '../app/dealKit';

it('the window close guard captures a mounted editor before its first autosave', async () => {
  const { store } = make();
  const { local } = store.services;
  prepareWindowRuntime(store, { imports: new MemoryKeptImports() });
  const catalog = windowCatalog(store);
  await catalog.dispatch({ name: 'InitializeWindow', input: {} });
  const { EditField } = await import('../../src/ui/editField');
  const root = document.body.appendChild(document.createElement('div'));
  const removeGuard = installCloseGuard(store);
  const close = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  const text = '  Latest response\nKeep exactly.  ';
  const commit = vi.fn(async () => ({ ok: true }));
  try {
    await act(() => render(
      <EditField label="Response" multiline value="" rev={1} keep="question:response" commit={commit} />,
      root,
    ));
    const field = root.querySelector('textarea')!;
    act(() => {
      field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      field.value = text;
      field.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
    });
    expect(local.read(KEPT_TEXT_KEY)).toBeNull();
    const write = vi.spyOn(local, 'write').mockReturnValueOnce(fail({ kind: 'storageFull', message: 'Refused' }));
    expect(close()).toBe(false);
    expect(field.value).toBe(text);
    write.mockRestore();
    expect(close()).toBe(true);
    expect(local.read(KEPT_TEXT_KEY)).toMatchObject({
      'edit-field': [['question:response', { text, base: '', rev: 1 }]],
    });
    expect(commit).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    removeGuard();
    await act(() => render(null, root));
    root.remove();
    await catalog.dispatch({ name: 'PageHideWindow', input: { persisted: false } });
  }
});
