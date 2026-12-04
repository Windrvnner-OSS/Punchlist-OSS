import { expect, test, vi } from 'vitest';
import { retireWindowCatalog } from '../../src/app/windowCatalog';
import { run } from '../../src/shell/common';
import { MemoryKeptImports } from '../../src/adapters/keptImports';
import { make } from '../app/conversationsKit';

vi.mock('../../src/ui/app', () => ({ App: () => null }));
vi.mock('../../src/ui/popups', () => ({ installPopups: () => {} }));

test('shell startup warns when the window catalog refuses startup', async () => {
  const { store } = make();
  const root = document.body.appendChild(document.createElement('div'));
  root.id = 'root';
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  retireWindowCatalog(store);
  try {
    await run(store, new MemoryKeptImports());
    expect(store.get().ui.toasts.map(({ text }) => text)).toEqual([
      'Catalog session is no longer available',
      'Catalog session is no longer available',
    ]);
  } finally {
    await store.quiesce();
    vi.unstubAllGlobals();
    root.remove();
  }
});
