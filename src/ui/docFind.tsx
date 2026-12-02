// Find in the open document (Ctrl F): a small pill at the top of the reading pane. The matching and stepping are the
// app's (src/app/docFind.ts); this holds what the pill shows and paints, and asks PdfPage to mark the matches.
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  cachedPages, findInDocument, firstFrom, heldDocument, matchesOnPage, stepMatch, type FindMatch, type HeldDocument,
} from '../app/docFind';
import { Icon } from './icons';
import { closeOnEscape } from './focus';
import { readPageItems, type PageFound } from './pdfPage';

type Status = 'idle' | 'searching' | 'done' | 'failed';

/** The text shown beside the field: where the current match is, or how the search is going. */
function countText(status: Status, count: number, at: number | null): string {
  if (status === 'searching') return 'Searching…';
  if (status === 'failed') return 'Couldn’t search';
  if (status === 'idle') return '';
  return count === 0 ? 'No matches' : `${(at ?? 0) + 1} of ${count}`;
}

/** Ctrl F (app.tsx) opens the pill, or takes the cursor back to its field when it is open; Escape closes it. */
function useFindEvents(setOpen: (open: boolean) => void) {
  useEffect(() => {
    const onFind = () => {
      setOpen(true);
      const field = document.getElementById('doc-find') as HTMLInputElement | null;
      field?.focus();
      field?.select();
    };
    const onClose = () => setOpen(false);
    document.addEventListener('doc-find', onFind);
    document.addEventListener('doc-find-close', onClose);
    return () => {
      document.removeEventListener('doc-find', onFind);
      document.removeEventListener('doc-find-close', onClose);
    };
  }, []);
}

/**
 * The find pill's state for the document at `url` (null when it has no pages to search): the typed words, the matches
 * on every page, and the current one. A new keystroke, document or page count starts the search again.
 */
export function useFind(docId: string, shownUrl: string | null, shownPages: number | null, shown: number | null,
  goToPage: (page: number) => void) {
  const held = useRef<HeldDocument | null>(null);
  held.current = heldDocument(held.current, docId, shownUrl, shownPages);
  const url = held.current?.url ?? null;
  const pageCount = held.current?.pageCount ?? null;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<FindMatch[]>([]);
  const [at, setAt] = useState<number | null>(null);
  const [status, setStatus] = useState<Status>('idle');
  const [turn, setTurn] = useState(0);          // counts the arrow and Enter steps, which bring the match into view
  const reader = useMemo(() => cachedPages((page) => readPageItems(url ?? '', page)), [url]);
  const here = useRef({ shown, goToPage });
  here.current = { shown, goToPage };
  useEffect(() => {
    if (!open || !url || !pageCount || !query.trim()) {
      setMatches([]);
      setAt(null);
      setStatus('idle');
      return;
    }
    let stale = false;
    setMatches([]);                  // the last search's matches are not shown while a new one runs, or after it fails
    setAt(null);
    setStatus('searching');
    findInDocument(reader, pageCount, query, () => stale).then((found) => {
      if (found === null || stale) return;
      const first = firstFrom(found, here.current.shown ?? 1);
      setMatches(found);
      setAt(first);
      setStatus('done');
      if (first !== null && found[first].page !== here.current.shown) here.current.goToPage(found[first].page);
    }, () => {
      if (!stale) setStatus('failed');
    });
    return () => {
      stale = true;
    };
  }, [open, query, url, pageCount, reader]);
  useFindEvents(setOpen);
  const step = (direction: 1 | -1) => {
    const to = stepMatch(matches.length, at, direction);
    if (to === null) return;
    setAt(to);
    setTurn((count) => count + 1);
    if (matches[to].page !== shown) goToPage(matches[to].page);
  };
  const found: PageFound = useMemo(
    () => ({ ...matchesOnPage(matches, shown, at), turn }), [matches, shown, at, turn]);
  return { open, setOpen, query, setQuery, matches, at, status, step, found };
}

/** The pill: the field, where the current match is, the arrows between matches, and close. */
export function FindPill({ find }: { find: ReturnType<typeof useFind> }) {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  const keys = (e: KeyboardEvent) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    find.step(e.shiftKey ? -1 : 1);
  };
  const none = find.matches.length === 0;
  return (
    <div class="docfind" role="search" aria-label="Find in document"
      onKeyDown={closeOnEscape(() => find.setOpen(false))}>
      <label class="psearch"><Icon name="search" size={14} />
        <input id="doc-find" ref={field} value={find.query} placeholder="Find in document"
          aria-label="Find in document" onKeyDown={keys}
          onInput={(e) => find.setQuery((e.currentTarget as HTMLInputElement).value)} />
      </label>
      <span class="fcount" aria-live="polite">{countText(find.status, find.matches.length, find.at)}</span>
      <button type="button" id="find-prev" title="Previous match · Shift Enter" aria-label="Previous match"
        disabled={none} onClick={() => find.step(-1)}><Icon name="chevup" size={15} /></button>
      <button type="button" id="find-next" title="Next match · Enter" aria-label="Next match"
        disabled={none} onClick={() => find.step(1)}><Icon name="chev" size={15} /></button>
      <button type="button" id="find-close" title="Close find · Esc" aria-label="Close find"
        onClick={() => find.setOpen(false)}><Icon name="close" size={15} /></button>
    </div>
  );
}

/** Escape closes the find pill, wherever the cursor is; true when it was open and has been told to close. */
export function closeFindOnEscape(e: KeyboardEvent, typing: boolean, target: HTMLElement): boolean {
  const open = !!document.querySelector('.docfind');
  if (e.key !== 'Escape' || !open || (typing && target.id !== 'doc-find' && target.id !== 'pask')) return false;
  document.dispatchEvent(new CustomEvent('doc-find-close'));
  return true;
}

/**
 * Ctrl or Cmd F finds in the open document (the window has no menu to do it), not under a menu or from another field;
 * true when it opened the pill.
 */
export function openFindOnCtrlF(e: KeyboardEvent, reading: boolean, typing: boolean, target: HTMLElement): boolean {
  const asked = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f';
  if (!asked || !reading || (typing && target.id !== 'doc-find') || !document.querySelector('.docbody .page.pdf')) {
    return false;
  }
  if (document.querySelector('[role="menu"], [data-menu]')) return false;
  e.preventDefault();
  document.dispatchEvent(new CustomEvent('doc-find'));
  return true;
}
