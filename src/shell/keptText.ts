import { initializeKeptText, saveKeptDrafts } from '../app/keptText';
import { flushKeptImports } from '../app/keptImports';
import type { LocalStore } from '../ports';

/** Restore kept typing before importing the screens, then flush it as the window goes away. */
export function startKeptText(local: LocalStore) {
  initializeKeptText(local);
  const hidden = () => {
    if (document.visibilityState === 'hidden') saveKeptDrafts();
  };
  window.addEventListener('pagehide', saveKeptDrafts);
  document.addEventListener('visibilitychange', hidden);
  return () => {
    window.removeEventListener('pagehide', saveKeptDrafts);
    document.removeEventListener('visibilitychange', hidden);
  };
}

/** A graceful desktop close or reload can wait when a draft or import was refused. */
export function guardWindowClose(
  window: Pick<EventTarget, 'addEventListener'>, flushFields: () => boolean, refused: () => void,
) {
  window.addEventListener('beforeunload', (event) => {
    const fields = flushFields();
    const imports = flushKeptImports();
    if (fields && imports === true) return;
    event.preventDefault();
    refused();
  });
}
