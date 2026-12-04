import type { Store } from '../app/store';
import { dispatchWindowClose } from '../app/windowLifecycle';
import type { WindowCatalog } from '../app/windowCatalog';
import { guardWindowClose } from './keptText';

export function installCloseGuard(store: Store) {
  let message = '';
  const acknowledge = () => {
    const result = dispatchWindowClose(store, { name: 'FlushWindowClose', input: {} });
    message = result.ok ? '' : result.error.message;
    return result.ok;
  };
  return guardWindowClose(window, acknowledge, () => {
    if (!store.get().ui.toasts.some((notice) => notice.text === message)) {
      store.toast(message, 'warn', undefined, 'stays');
    }
  });
}

export function watchWindow(catalog: WindowCatalog) {
  const focus = () => { void catalog.dispatch({ name: 'FocusWindow', input: {} }); };
  const hidden = () => {
    if (document.visibilityState === 'hidden') void catalog.dispatch({ name: 'WindowHidden', input: {} });
  };
  const exit = ({ persisted }: PageTransitionEvent) => {
    void catalog.dispatch({ name: 'PageHideWindow', input: { persisted } });
  };
  window.addEventListener('focus', focus);
  window.addEventListener('pagehide', exit);
  document.addEventListener('visibilitychange', hidden);
  return () => {
    window.removeEventListener('focus', focus);
    window.removeEventListener('pagehide', exit);
    document.removeEventListener('visibilitychange', hidden);
  };
}
