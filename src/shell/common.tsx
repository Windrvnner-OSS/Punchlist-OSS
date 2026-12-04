/**
 * What both shells set up the same way: the commands the Store runs, the theme, and mounting the app. The browser demo
 * (main.tsx) and the desktop app (desktop.tsx) differ only in the services they give the Store.
 */
import { installPopups } from '../ui/popups';
import { render } from 'preact';
import { retireWindowCatalog, windowCatalog } from '../app/windowCatalog';
import type { Store } from '../app/store';
import type { Schedule } from '../app/storeSeams';
import { CONNECTED } from '../app/connection';
import { startUnattended } from '../app/unattended';
import { followDealRoute } from './dealRoute';
import { bindFolderRuntime } from '../app/folderReplacement';
import { checkpointWindow, guardWindowClose, startKeptText } from './keptText';
import { initializeKeptImports } from '../app/keptImports';
import type { KeptImports } from '../ports';
import '../styles.css';
import '../ui/ui.css';

/** The window's frame, which the Store renders its peer changes on (#1240). */
export const frameSchedule: Schedule = (fn) => {
  const frame = requestAnimationFrame(fn);
  return () => cancelAnimationFrame(frame);
};

/** Theme, focus refresh, mount, and start: the same in both shells once the Store is made. */
export async function run(store: Store, imports: KeptImports, desktopActive?: () => boolean) {
  startKeptText(store.services.local);
  initializeKeptImports(imports);
  const [{ App }, { startKeepingDrafts }, { flushFieldDrafts }] = await Promise.all([
    import('../ui/app'),
    import('../app/startKeepingDrafts'),
    import('../app/fieldDrafts'),
  ]);
  if (desktopActive) {
    bindFolderRuntime(store, {
      active: desktopActive,
      checkpoint: () => checkpointWindow(flushFieldDrafts),
      freeze: (frozen) => { document.body.inert = frozen; },
    });
    guardWindowClose(window, flushFieldDrafts, () => {
      store.toast('Your changes couldn’t be saved on this PC. Try closing again.', 'warn', undefined, 'stays');
    });
  }
  startKeepingDrafts(store);
  // Appearance: the person's choice, or Windows' when they chose to match it. The themes themselves are the tokens in styles.css.
  const sysLight = matchMedia('(prefers-color-scheme: light)');
  // written only when it changes: it runs on every change to the store, and writing even the same value restyles the
  // whole page, which with 2,000 questions on screen took about 120ms a save
  const applyTheme = () => { const t = store.get().prefs.theme; const want = t === 'system' ? (sysLight.matches ? 'light' : 'dark') : t; if (document.documentElement.dataset.theme !== want) document.documentElement.dataset.theme = want; };
  applyTheme(); sysLight.addEventListener('change', applyTheme); store.subscribe(applyTheme);
  // the store rotates while the window is in the background: ask again when the person comes back
  window.addEventListener('focus', () => { store.touchCached(); void store.refreshSync(); });
  // a window closing stops counting as alive at once, so one opened next does not wait on its drafts
  window.addEventListener('pagehide', (event) => {
    retireWindowCatalog(store, event.persisted);
    if (!event.persisted) store.closing();
  });

  // editField.tsx listens to this event: a field sends its own text again once the app is connected
  store.onNavigate((hash) => { location.hash = hash; });
  store.onConnected(() => window.dispatchEvent(new Event(CONNECTED)));
  store.watchSignIn();     // read-only while nobody is signed in to Intelligence (desktop)
  render(<App store={store} catalog={windowCatalog(store)} />, document.getElementById('root')!);
  installPopups();         // menus and popovers in the top layer, in popup glass over their backdrop (popups.ts)
  startUnattended(store);
  followDealRoute(store);
  void store.boot();
}
