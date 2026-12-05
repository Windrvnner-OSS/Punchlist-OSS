/**
 * A ref callback that puts the focus on its element once, when it first appears, and never again on a later render
 * (the element is marked with `data-f`).
 */
export function focusOnce(el: HTMLElement | null, options?: FocusOptions) {
  if (!el || el.dataset.f) return;
  el.dataset.f = '1';
  el.focus(options);
}

/** As focusOnce, without scrolling anything to bring the element into view. */
export const focusOnceInPlace = (el: HTMLElement | null) => focusOnce(el, { preventScroll: true });

/** A keydown handler that calls `close` on Escape, and keeps the key from closing anything under it too. */
export const closeOnEscape = (close: () => void) => (e: KeyboardEvent) => {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  close();
};
