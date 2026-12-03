import type { ComponentChildren } from 'preact';
import { showTip, hideTip } from './tip';

/**
 * A small ring beside a cited document when its quote could not be confirmed in it (`Source.quoteUnconfirmed`).
 * It is a status mark, not a control: hovering it says why. The backend decides; this only shows it.
 */
export function UnconfirmedMark() {
  const words = 'Quote not confirmed in the document';
  return <span class="qmark" role="img" aria-label={words}
    onMouseEnter={(e) => { e.stopPropagation(); showTip(e.currentTarget as HTMLElement, words, 200); }}
    onMouseLeave={(e) => hideTip(e.currentTarget as HTMLElement)} />;
}

/** A sentence the documents do not support, in the faintest ink; hovering says so. */
export function AbsentText({ text, children }: { text: string; children?: ComponentChildren }) {
  const words = 'Not found in the documents read';
  return <span class="absent" tabIndex={0} aria-label={`${text} ${words}`}
    onFocus={(e) => showTip(e.currentTarget as HTMLElement, words, 200)}
    onBlur={(e) => hideTip(e.currentTarget as HTMLElement)}
    onMouseEnter={(e) => showTip(e.currentTarget as HTMLElement, words, 200)}
    onMouseLeave={(e) => hideTip(e.currentTarget as HTMLElement)}>{children ?? text}</span>;
}
