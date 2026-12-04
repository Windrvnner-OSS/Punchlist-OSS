/** A graceful desktop close or reload can wait when a draft or import was refused. */
export function guardWindowClose(window: EventTarget, acknowledge: () => boolean, refused: () => void) {
  const close = (event: Event) => {
    if (acknowledge() === true) return;
    event.preventDefault();
    refused();
  };
  window.addEventListener('beforeunload', close);
  return () => window.removeEventListener('beforeunload', close);
}
