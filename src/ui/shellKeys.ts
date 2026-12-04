import { useEffect } from 'preact/hooks';
import { isReading, type State } from '../app/state';
import type { Store } from '../app/store';
import type { WindowCatalog } from '../app/windowCatalog';
import { latestUndoNotice, undoFromNotice } from '../app/undoNotice';
import { closeDocument } from './nav';
import { closeFindOnEscape, openFindOnCtrlF } from './docFind';

export function useShellKeys(store: Store, catalog: WindowCatalog) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => shellKey(event, store, catalog);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [store, catalog]);
}

function shellKey(event: KeyboardEvent, store: Store, catalog: WindowCatalog) {
  const target = event.target as HTMLElement;
  const typing = target.matches?.('input, textarea, select') || target.isContentEditable;
  const state = store.get().ui;
  const shortcut = (event.ctrlKey || event.metaKey) && !event.altKey;
  if (shortcut && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    togglePalette(store, state.palette);
    return;
  }
  if (shortcut && !event.shiftKey && event.key === 'Enter' && typing && saveCard(event, target)) return;
  if (document.querySelector('.scrim')) return;
  if (shortcut && !event.shiftKey && event.key.toLowerCase() === 'z' && !typing) {
    undoShortcut(event, store, catalog, state);
    return;
  }
  readingKeys(event, target, typing, store, state);
}

function togglePalette(store: Store, open: boolean) {
  if (open) {
    store.ui({ palette: false });
    (document.activeElement as HTMLElement | null)?.blur?.();
    return;
  }
  if (!document.querySelector('.scrim') && store.get().boot.stage === 'ready') store.ui({ palette: true });
}

function saveCard(event: KeyboardEvent, target: HTMLElement) {
  const card = target.closest(':has(> .cacts)');
  const button = card?.querySelector<HTMLButtonElement>(':scope > .cacts .btn.pri');
  if (!button) return false;
  event.preventDefault();
  if (!button.disabled) button.click();
  return true;
}

function readingKeys(event: KeyboardEvent, target: HTMLElement, typing: boolean, store: Store, state: State['ui']) {
  const reading = isReading(state);
  if (closeFindOnEscape(event, typing, target)) return;
  if (event.key === 'Escape' && (!typing || target.id === 'pask') && closeReader(store, reading, state.side)) return;
  if (reading && documentKey(event, typing)) return;
  if (openFindOnCtrlF(event, reading, typing, target)) return;
  if (!typing) queueKey(event);
}

function closeReader(store: Store, reading: boolean, side: State['ui']['side']) {
  if (reading) {
    closeDocument(store);
    return true;
  }
  if (!side) return false;
  store.ui({ side: null });
  return true;
}

function documentKey(event: KeyboardEvent, typing: boolean) {
  if (zoomKey(event)) return true;
  if (typing || document.querySelector('[role="menu"], [data-menu]')) return false;
  const { key } = event;
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const button = document.querySelector<HTMLButtonElement>(key === 'ArrowRight' ? '#doc-next' : '#doc-prev');
    if (button && !button.disabled) {
      event.preventDefault();
      button.click();
    }
    return true;
  }
  if (key !== 'PageUp' && key !== 'PageDown') return false;
  if (document.querySelector('#page-next')) {
    event.preventDefault();
    document.dispatchEvent(new CustomEvent('page-key', { detail: key === 'PageDown' ? 1 : -1 }));
  }
  return true;
}

function zoomKey(event: KeyboardEvent) {
  const { key } = event;
  if (!(event.ctrlKey || event.metaKey) || event.altKey || !['=', '+', '-', '_', '0'].includes(key)) return false;
  event.preventDefault();
  // #1739: Shift+Minus reports an underscore and still zooms out.
  const step = key === '0' ? 0 : key === '-' || key === '_' ? -1 : 1;
  document.dispatchEvent(new CustomEvent('page-zoom', { detail: step }));
  return true;
}

function queueKey(event: KeyboardEvent) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  if (event.defaultPrevented || !document.body.classList.contains('queued')) return;
  if (document.querySelector('[role="menu"], [data-menu], [data-holds-work]')) return;
  const step = event.key === 'ArrowDown' ? 1 : -1;
  const button = document.querySelector<HTMLElement>(`.qarrows [data-qstep="${step}"]`);
  if (!button) return;
  event.preventDefault();
  // A held key stops at the end of the list.
  if (!event.repeat || !button.hasAttribute('data-wraps')) button.click();
}

// #1739: Keyboard Undo and the notice button submit the same catalog request.
function undoShortcut(event: KeyboardEvent, store: Store, catalog: WindowCatalog, state: State['ui']) {
  const notice = latestUndoNotice(state);
  if (!notice) return;
  event.preventDefault();
  void undoFromNotice(store, notice, catalog);
}
