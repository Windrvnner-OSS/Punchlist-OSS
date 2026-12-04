import { render } from 'preact';
import { act } from 'preact/test-utils';
import { expect, it } from 'vitest';
import type { Store } from '../../src/app/store';
import type { WindowCatalog } from '../../src/app/windowCatalog';
import { useShellKeys } from '../../src/ui/shellKeys';

it.each([
  ['Ctrl', { ctrlKey: true }],
  ['Cmd', { metaKey: true }],
] as const)('%s+Shift+Minus zooms out of the document and consumes the key', (_, modifier) => {
  const host = document.createElement('div');
  document.body.append(host);
  const store = { get: () => ({ ui: { doc: {} } }) } as Store;
  const zooms: number[] = [];
  const recordZoom = (event: Event) => zooms.push((event as CustomEvent<number>).detail);
  function Shell() {
    useShellKeys(store, {} as WindowCatalog);
    return null;
  }

  document.addEventListener('page-zoom', recordZoom);
  try {
    act(() => render(<Shell />, host));
    const key = new KeyboardEvent('keydown', {
      ...modifier, key: '_', code: 'Minus', shiftKey: true, bubbles: true, cancelable: true,
    });
    host.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(true);
    expect(zooms).toEqual([-1]);
  } finally {
    act(() => render(null, host));
    host.remove();
    document.removeEventListener('page-zoom', recordZoom);
  }
});
