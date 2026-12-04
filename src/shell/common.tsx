/**
 * What both shells set up the same way: the commands the Store runs, the theme, and mounting the app. The browser demo
 * (main.tsx) and the desktop app (desktop.tsx) differ only in the services they give the Store.
 */
import { installPopups } from '../ui/popups';
import { render } from 'preact';
import type { Store } from '../app/store';
import type { Schedule } from '../app/storeSeams';
import { CONNECTED } from '../app/connection';
import { installCloseGuard, watchWindow } from './windowRuntime';
import { prepareWindowRuntime, type RetainedWindowReads } from '../app/windowRuntime';
import { windowCatalog } from '../app/windowCatalog';
import type { KeptImports } from '../ports';
import '../styles.css';
import '../ui/ui.css';

/** The window's frame, which the Store renders its peer changes on (#1240). */
export const frameSchedule: Schedule = (fn) => {
  const frame = requestAnimationFrame(fn);
  return () => cancelAnimationFrame(frame);
};

/** Theme, focus refresh, mount, and start: the same in both shells once the Store is made. */
export async function run(
  store: Store, imports: KeptImports, desktopActive?: () => boolean, retained?: RetainedWindowReads,
) {
  const desktop = desktopActive && {
    active: desktopActive,
    freeze: (frozen: boolean) => { document.body.inert = frozen; },
  };
  const openingHash = location.hash;
  const own = prepareWindowRuntime(store, {
    imports, desktop, retained, openingHash,
  });
  const catalog = windowCatalog(store);
  const initialized = await catalog.dispatch({ name: 'InitializeWindow', input: {} });
  if (!initialized.ok) store.toast(initialized.error.message, 'warn');
  own(watchWindow(catalog));
  if (desktop) own(installCloseGuard(store));
  const { App } = await import('../ui/app');
  own(followTheme(store));
  own(store.onNavigate((hash) => { location.hash = hash; }));
  own(store.onConnected(() => window.dispatchEvent(new Event(CONNECTED))));
  render(<App store={store} catalog={catalog} reload={() => location.reload()} />, document.getElementById('root')!);
  installPopups();
  void catalog.dispatch({ name: 'BootWindow', input: {} }).then((boot) => {
    if (!boot.ok) store.toast(boot.error.message, 'warn');
  });
}

function followTheme(store: Store) {
  const sysLight = matchMedia('(prefers-color-scheme: light)');
  const apply = () => {
    const theme = store.get().prefs.theme;
    const want = theme === 'system' ? (sysLight.matches ? 'light' : 'dark') : theme;
    if (document.documentElement.dataset.theme !== want) document.documentElement.dataset.theme = want;
  };
  apply();
  sysLight.addEventListener('change', apply);
  const stop = store.subscribe(apply);
  return () => {
    sysLight.removeEventListener('change', apply);
    stop();
  };
}
