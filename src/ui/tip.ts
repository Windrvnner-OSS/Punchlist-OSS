/**
 * One small tooltip for the whole app, used to show a name in full where it has been
 * shortened. It belongs to the element that asked for it and goes when that element
 * does, or on any key press, click, scroll or navigation.
 */
import { realTime, type Time } from '../app/storeTime';

let tip: HTMLDivElement | null = null;
let owner: HTMLElement | null = null;
let wired = false;
let cancelShow: (() => void) | null = null;
/** whose clock the show delay runs on: the Store once the app has bound it (#1407), the real timers before that */
let time: Pick<Time, 'after'> = realTime;

/** The app hands over its Store, so the tooltip's delay runs on the Store's time; the returned function lets go. */
export function bindTipTime(store: Pick<Time, 'after'>): () => void {
  time = store;
  return () => { time = realTime; };
}

export function showTip(anchor: HTMLElement, text: string, delayMs = 350) {
  hideTip();
  owner = anchor;
  if (!wired) { wired = true; for (const ev of ['keydown', 'mousedown', 'wheel', 'hashchange', 'blur'] as const) window.addEventListener(ev, () => hideTip(), true); }
  cancelShow = time.after(delayMs, () => {
    if (owner !== anchor || !anchor.isConnected) return;
    tip = document.createElement('div'); tip.className = 'tip'; tip.setAttribute('role', 'tooltip'); tip.textContent = text;
    document.body.appendChild(tip);
    // an anchor that wraps hangs the tip from the line it starts on, as a source popover does (ref.tsx)
    const a = anchor.getClientRects()[0] ?? anchor.getBoundingClientRect(), t = tip.getBoundingClientRect();
    const left = Math.max(12, Math.min(a.left, innerWidth - t.width - 12));
    const top = a.top - t.height - 8 >= 12 ? a.top - t.height - 8 : a.bottom + 8;
    tip.style.left = `${left}px`; tip.style.top = `${top}px`;
  });
}
/** With an element: only if the tooltip is that element's. */
export function hideTip(of?: HTMLElement) {
  if (of && owner !== of) return;
  cancelShow?.();
  cancelShow = null;
  tip?.remove();
  tip = null;
  owner = null;
}
