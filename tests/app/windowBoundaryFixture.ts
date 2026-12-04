import { vi } from 'vitest';
import type { Store } from '../../src/app/store';
import { retireWindowCatalog } from '../../src/app/windowCatalog';

export const boundaries = ['retirement', 'actor change', 'sign-out'] as const;
export type Boundary = typeof boundaries[number];

export function crossBoundary(store: Store, change: Boundary) {
  if (change === 'retirement') {
    retireWindowCatalog(store);
    return () => undefined;
  }
  if (change === 'sign-out') {
    const readOnly = vi.spyOn(store, 'readOnly').mockReturnValue('Signed out');
    return () => readOnly.mockRestore();
  }
  const get = store.get.bind(store);
  const actor = vi.spyOn(store, 'get').mockImplementation(() => ({
    ...get(), user: { name: 'Another analyst', initials: 'AA' },
  }));
  return () => actor.mockRestore();
}
