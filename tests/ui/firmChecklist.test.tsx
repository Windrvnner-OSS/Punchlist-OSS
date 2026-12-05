import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import './keptTextSession';
import { bringIn } from '../../src/app/checklistImport';
import { FirmChecklistDialog } from '../../src/ui/firmChecklist';
import { StoreContext } from '../../src/ui/hooks';
import { recoveryApp } from '../app/recoveryKit';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
});
afterEach(() => vi.unstubAllGlobals());

it.each([false, true])('shows the shelf without import actions (has a list: %s)', async (populated) => {
  const { store, repo } = recoveryApp();
  const host = document.createElement('div');
  document.body.append(host);
  try {
    await store.boot();
    if (populated) {
      const result = await bringIn(store, {
        layer: 'sector', name: 'Solar', items: [{ text: 'Tax returns' }], file: '', fileDate: '',
      });
      expect(result.ok).toBe(true);
    }
    await act(() => render(<StoreContext.Provider value={store}><FirmChecklistDialog /></StoreContext.Provider>, host));
    expect(host.querySelector('#fl-import, #fl-drop, input[type="file"]')).toBeNull();
    expect(host.textContent).not.toContain('Replace…');
    expect(host.querySelectorAll('.fl-sec')).toHaveLength(4);
    if (populated) expect(host.querySelector('[data-list="Solar"]')?.textContent).toContain('1 item');
  } finally {
    render(null, host);
    host.remove();
    store.closing();
    await repo.close();
  }
});
