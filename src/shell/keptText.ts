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

/** Both local writes must acknowledge before the desktop changes folders or exits. */
export function checkpointWindow(flushFields: () => boolean): boolean {
  let fields = false;
  try {
    fields = flushFields() === true;
  } catch {
    // A failed field capture must still give imports their own write attempt.
  }
  return flushKeptImports() === true && fields;
}

/** A graceful desktop close or reload can wait when a draft or import was refused. */
export function guardWindowClose(
  window: Pick<EventTarget, 'addEventListener'>, flushFields: () => boolean, refused: () => void,
) {
  window.addEventListener('beforeunload', (event) => {
    if (checkpointWindow(flushFields)) return;
    event.preventDefault();
    refused();
  });
}
