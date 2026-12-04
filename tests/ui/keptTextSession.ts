import { beforeAll, vi } from 'vitest';
import { BrowserLocal, MemoryLocal } from '../../src/adapters/local';
import { initializeKeptText } from '../../src/app/keptText';

// UI modules make their maps when loaded, after the real shell has restored the saved text.
initializeKeptText(typeof window === 'undefined' ? new MemoryLocal() : new BrowserLocal());
let stopFlush: (() => void) | undefined;
if (typeof window !== 'undefined') beforeAll(watchCheckpoints);

export async function restartKeptText() {
  stopFlush?.();
  vi.resetModules();
  const { initializeKeptText: start } = await import('../../src/app/keptText');
  start(new BrowserLocal());
  await watchCheckpoints();
}

async function watchCheckpoints() {
  const { flushFieldDrafts } = await import('../../src/app/fieldDrafts');
  const { checkpointWindowDrafts } = await import('../../src/app/windowCheckpoint');
  const capture = () => { void checkpointWindowDrafts(flushFieldDrafts).imports; };
  const hidden = () => { if (document.visibilityState === 'hidden') capture(); };
  window.addEventListener('pagehide', capture);
  document.addEventListener('visibilitychange', hidden);
  stopFlush = () => {
    window.removeEventListener('pagehide', capture);
    document.removeEventListener('visibilitychange', hidden);
  };
}
