import type { ComponentChildren, RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { qaChanged, qaVersions, type sharedNumbers, type State } from '../app/state';
import { changedColumnCells, qaRowDraft, type selectedRowId, selectedRowIndex } from '../app/qaView';
import type { logOf } from '../app/qaLog';
import { AI_LABEL } from '../control';
import { withoutAbsentMarkers } from '../domain/cite';
import type { Question, QuestionStatus } from '../domain/model';
import { isDraftStale } from '../domain/transitions';
import { fmtDate, type useStore } from './hooks';
import { Icon } from './icons';
import { qaDeleteReturn, qaQuestionOpensResolve, type QaDeleteReturn } from '../app/qaPanelWorkflow';
import { openResolve } from '../app/resolveWorkflow';

type QaColumns = State['prefs']['hideCols'];
export const STATUS_LABEL: Record<QuestionStatus, string> = {
  open: 'Open', answered: 'Answered', closed: 'Closed',
};

// Return to a question restored by Undo while its former neighbor is still open.
export function useQaDeleteReturn(
  questions: State['questions'], selectedId: string | null, select: (id: string) => void,
) {
  const back = useRef<QaDeleteReturn | null>(null);
  useLayoutEffect(() => {
    const { pending, restored } = qaDeleteReturn(questions, selectedId, back.current);
    back.current = pending;
    if (restored) select(restored);
  });
  return back;
}

export function useShowQaPanel(selectedId?: string) {
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    const view = document.getElementById('view');
    const panel = document.querySelector('.qpanel');
    if (selectedId && view && panel &&
      (!wasOpen.current || panel.getBoundingClientRect().top < view.getBoundingClientRect().top)) {
      view.scrollTo({ top: 0 });
    }
    wasOpen.current = !!selectedId;
  }, [selectedId]);
}

export function closeQaOnEscape(event: KeyboardEvent, close: () => void) {
  if (event.key !== 'Escape' || event.defaultPrevented) return;
  event.preventDefault();
  close();
}

export function moveQaCursor(
  event: KeyboardEvent, element: HTMLDivElement | null, list: Question[], at: ReturnType<typeof selectedRowId>,
) {
  const key = event.key;
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageDown', 'PageUp'].includes(key)) return;
  const current = selectedRowIndex(list, at ?? null);
  // A page is the rows that fit, less one, so the last row seen stays in view.
  const rowHeight = element?.querySelector('.li')?.getBoundingClientRect().height || 58;
  const page = Math.max(1, Math.floor((element?.clientHeight ?? 400) / rowHeight) - 1);
  const steps = { ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page };
  const target = key === 'Home' ? 0 : key === 'End' ? list.length - 1 : current + steps[key as keyof typeof steps];
  const index = Math.max(0, Math.min(list.length - 1, target));
  if (!list[index]) return;
  event.preventDefault();
  return { index, id: list[index].id };
}

export function qaListClass(hide: QaColumns, wide: boolean) {
  return `md ${wide ? 'wide' : ''} ${hide.priority ? 'nopr' : ''} ${hide.askedBy ? 'noby' : ''}`;
}

// The height the deal header and trail last gave back to the list.
let headerGave = 0;

export function qaHeaderSpace() {
  return headerGave;
}

export function useQaHeaderScroll() {
  // Scrolling down tucks the header so more rows fit. Scrolling up brings it back.
  // The trail, ask box, controls and column heads stay (#593, design C).
  // `tuck` is the height the header row gives back, which the list takes; 0 is not tucked.
  const [tuck, setTuck] = useState(0);
  const lastTop = useRef(0);
  const settling = useRef(0);
  // where the scroll last turned, so a slow scroll in small steps (a trackpad) adds up to a tuck or an untuck
  const turnedAt = useRef(0);
  const direction = useRef(0);
  function tuckOn(list: HTMLElement) {
    const top = list.scrollTop;
    const previousTop = lastTop.current;
    lastTop.current = top;
    const nextDirection = Math.sign(top - previousTop);
    if (nextDirection && nextDirection !== direction.current) {
      direction.current = nextDirection;
      turnedAt.current = previousTop;
    }
    // Moving the header changes the scroll position on its own.
    if (performance.now() < settling.current) {
      turnedAt.current = top;
      return;
    }
    const set = (height: number) => {
      settling.current = performance.now() + 400;
      turnedAt.current = top;
      setTuck(height);
    };
    if (tuck && shouldUntuckQaHeader(list, top, turnedAt.current)) {
      set(0);
      return;
    }
    if (tuck || top < 24 || top < turnedAt.current + 8) return;
    const amount = qaHeaderTuckHeight(list);
    if (amount !== undefined) {
      headerGave = amount;
      set(amount);
    }
  }
  return { tuck, setTuck, tuckOn };
}

function shouldUntuckQaHeader(list: HTMLElement, top: number, turnedAt: number) {
  // At the end, late sizing can make the list grow and its scroll position move up on its own.
  const atEnd = top >= list.scrollHeight - list.clientHeight - 1;
  return top < 24 || (top < turnedAt - 12 && !atEnd);
}

function qaHeaderTuckHeight(list: HTMLElement) {
  const head = document.querySelector<HTMLElement>('.headrow');
  if (!head) return;
  const typing = headerInUse(head);
  // The header keeps its rule and bottom margin. The trail gives up its bottom margin.
  const trail = document.querySelector<HTMLElement>('.home.qapage .trail');
  const amount = head.offsetHeight - 1 + (trail ? parseFloat(getComputedStyle(trail).marginBottom) : 0);
  // Leave room to scroll after tucking so the header does not come straight back.
  if (!typing && list.scrollHeight - list.clientHeight > amount + 48) return amount;
}

export function useQaHeaderFit(
  listRef: RefObject<HTMLDivElement | null>, rowCount: number, { tuck, setTuck }: ReturnType<typeof useQaHeaderScroll>,
) {
  // tucked, nothing in the header can take the focus (a Tab or a click while it slides away)
  useEffect(() => {
    const header = document.querySelector<HTMLElement>('.headrow');
    if (!header) return;
    header.inert = !!tuck;
    return () => { header.inert = false; };
  }, [tuck]);
  // Size the list for the returning header before it moves.
  useLayoutEffect(() => { if (!tuck) dispatchEvent(new Event('qa:fit')); }, [tuck]);
  // a filter can shorten the list until it no longer scrolls, with no scroll event to say so: the header comes back
  useLayoutEffect(() => {
    const list = listRef.current;
    if (tuck && list && list.scrollTop < 24) setTuck(0);
  }, [rowCount, tuck]);
}

export function qaGridColumns(hide: QaColumns, wide: boolean) {
  // The two text columns keep a width worth reading; names and dates give way first.
  const columns = ['auto'];
  if (!hide.priority) columns.push('auto');
  if (!hide.askedBy) columns.push('auto');
  columns.push(wide ? 'minmax(170px,1.1fr)' : 'minmax(0,1fr)');
  if (wide && !hide.response) columns.push('minmax(140px,1fr)');
  if (wide && !hide.respondedBy) columns.push('auto');
  if (wide && !hide.responded) columns.push('auto');
  if (wide && !hide.status) columns.push('auto');
  return columns.join(' ');
}

export function QaListHead({ hide }: { hide: QaColumns }) {
  return (
    <div class="lh" aria-hidden="true" data-sizes><span
              class="n">#</span>{!hide.priority && <span>Priority</span>}{!hide.askedBy &&
              <span>Submitted By</span>}<span>Question</span>{!hide.response &&
              <span>Response</span>}{!hide.respondedBy && <span>Responded By</span>}{!hide.responded &&
              <span>Response Date</span>}{!hide.status && <span>Status</span>}</div>
  );
}

export interface QaOptionProps {
  store: ReturnType<typeof useStore>;
  s: State;
  dealId: string;
  hide: QaColumns;
  wide: boolean;
  outsideFilter?: string;
  twice: ReturnType<typeof sharedNumbers>;
  at: ReturnType<typeof selectedRowId>;
  selectedId?: string;
  previous?: NonNullable<NonNullable<ReturnType<typeof logOf>>['last']>['changed'];
  mark: (question: Question) => string;
  tip: (question: Question) => string;
  select: (id: string) => void;
}

export function renderQaOption(r: Question, options: QaOptionProps) {
  const store = options.store;
  const { s, dealId, hide, wide, outsideFilter, twice, at, selectedId, previous, mark, tip, select } = options;
  return (
    <button type="button" key={r.id} role="option" data-q={r.id}
                  class={`li ${selectedId === r.id ? 'on' : ''} ${r.id === outsideFilter ? 'offfilter' : ''} `
                    + (qaVersions(s, r) ? 'cfrow' : '')}
                  title={tip(r) || undefined} aria-description={tip(r) || undefined}
                  data-conflict={s.conflicts[r.id] ? '' : undefined}
                  data-samenumber={!s.conflicts[r.id] && twice.has(r.n) ? '' : undefined}
                  tabIndex={at === r.id ? 0 : -1} aria-selected={selectedId === r.id} onClick={(e) => {
                    if (qaQuestionOpensResolve(s, r)) openResolve(store, dealId, r.id);
                    else if (selectedId === r.id && e.detail === 0) intoPanel();
                    else select(r.id);
                  }}>
                  <QaRow r={r} hide={hide} wide={wide} versions={qaVersions(s, r)} changed={qaChanged(s, r)}
                    was={previous?.[r.id]} mark={mark(r)} {...rowDraftProps(r)} />
                </button>
  );
}

// Enter on the row already open goes into it: to the Response, or while a draft is coming to its first button, else the
// Question, rather than a dozen Shift+Tabs back up the page. A click (detail > 0) only opens.
export function intoPanel() {
  const target = document.querySelector<HTMLElement>('.qpanel textarea.rtext:not(:disabled)') ??
    document.querySelector<HTMLElement>('.qpanel .qright button:not(:disabled)') ??
    document.querySelector<HTMLElement>('.qpanel textarea.qtext:not(:disabled)') ??
    document.querySelector<HTMLElement>('.qpanel');
  target?.focus();
}

/**
 * Something is being typed or chosen in the deal's header row: a rename, Deal status (its pick has the focus), or its ⋯
 * menu is open. The header is not tucked away then (#593).
 */
function headerInUse(head: HTMLElement): boolean {
  const focused = document.activeElement;
  const choosing = head.contains(focused) && !!focused?.matches('input, select, textarea, [role="combobox"]');
  return choosing || !!head.querySelector('[aria-expanded="true"]');
}

/**
 * What the response label says about a draft that is waiting in place of a response. The panel's label for a ready
 * draft is "Draft Response"; the table's tooltips keep their own words.
 */
export function draftSub(q: Question, ready = 'Draft Response'): string {
  const d = q.draft!;
  if (d.status === 'pending') return 'Drafting from the documents';
  if (d.status === 'failed' || d.status === 'none') return '';      // the box itself says what happened
  return isDraftStale(q) ? 'Drafted for the previous wording' : ready;
}
/** The same, in a table row's tooltips. */
const rowDraftNote = (q: Question) => draftSub(q, 'Draft from the documents');

function rowDraftProps(question: Question) {
  const { waiting, beside } = qaRowDraft(question, false);
  const note = waiting || beside ? rowDraftNote(question) : '';
  const draft = question.draft;
  const text = draft ? withoutAbsentMarkers(draft.text, draft.sources) : '';
  return { waiting: waiting ? text : '', beside: beside ? `${note}: ${text}` : '', draftNote: waiting ? note : '' };
}

type QaRowProps = {
  r: Question; hide: QaColumns; wide: boolean; versions: string; changed: string[];
  /** What each changed field held before, for the tooltip. */
  was?: Record<string, string>;
  mark: string; waiting: string; draftNote: string;
  /** A ready draft beside a response, for the cell's tooltip. */
  beside: string;
};

function renderQaResponseCell({ row, className, change, version }: {
  row: QaRowProps; className: string; change: ComponentChildren; version: ComponentChildren;
}) {
  const { r, versions, mark, waiting, beside, draftNote } = row;
  if (versions) return <span class="rs cfrs" title={mark}>{version}</span>;
  if (waiting) return <span class="rs dr" title={draftNote} data-draft>
    <b class="aim">{AI_LABEL}</b><span dir="auto">{waiting}</span>
  </span>;
  if (beside) return <span class={className} title={beside} data-draft dir="auto">{r.response}{change}</span>;
  if (r.response && r.provenance?.origin === 'ai') return <span class={`${className} dr has`}>
    <b class="aim">{AI_LABEL}</b><span dir="auto">{r.response}</span>{change}
  </span>;
  return <span class={className} dir="auto">{r.response || null}{change}</span>;
}

function renderQaStatusCell({ row, showResponse, className, change, version }: {
  row: QaRowProps; showResponse: boolean; className: string; change: ComponentChildren; version: ComponentChildren;
}) {
  return row.versions && !showResponse
    ? <span class="stc cfrs" title={row.mark}>{version}</span>
    : <span class={className}>{STATUS_LABEL[row.r.status]}{change}</span>;
}

/** A changed log field marks its cell, or the question cell when its column is hidden. */
function QaRow(props: QaRowProps) {
  const { r, hide, wide, versions, changed, was = {} } = props;
  const columns: Record<string, boolean> = {
    pr: !hide.priority, by: !hide.askedBy, q: true, rs: wide && !hide.response,
    rby: wide && !hide.respondedBy, rdt: wide && !hide.responded, stc: wide && !hide.status,
  };
  const cells = changedColumnCells(changed, was, (column) => columns[column]);
  const cls = (column: string) => `${column}${cells.has(column) ? ' chg' : ''}`;
  const chg = (column: string) => {
    const cell = cells.get(column);
    if (!cell) return null;
    const tip = [`${cell.names} changed in the Q&A log`, ...cell.was.map((value) => `was: ${value}`)].join(' · ');
    return <i class="chgi" role="img" aria-label={tip} title={tip}><Icon name="logedit" size={15} /></i>;
  };
  const version = <b class="cfw">{versions}</b>;
  return <>
    <span class="n">{r.n}</span>
    {columns.pr && <span class={cls('pr')}>{r.priority || null}{chg('pr')}</span>}
    {columns.by && <span class={cls('by')}>{r.askedBy || '—'}{chg('by')}</span>}
    <span class={cls('q')} dir="auto">{r.text.trim() ? r.text : <i>New question</i>}{chg('q')}</span>
    {columns.rs && renderQaResponseCell({ row: props, className: cls('rs'), change: chg('rs'), version })}
    {columns.rby && <span class={cls('rby')}>{r.respondedBy || null}{chg('rby')}</span>}
    {columns.rdt && <span class={cls('rdt')}>{fmtDate(r.responded)}{chg('rdt')}</span>}
    {columns.stc && renderQaStatusCell({
      row: props, showResponse: columns.rs, className: cls('stc'), change: chg('stc'), version,
    })}
  </>;
}

/** The visible heads sit over the hidden cells that size the columns as the list scrolls. */
export function Heads({ listRef }: { listRef: RefObject<HTMLDivElement | null> }) {
  const own = useRef<HTMLDivElement>(null);
  const [cells, setCells] = useState<{ t: string; n: boolean; l: number; w: number }[]>([]);
  const place = () => {
    const list = listRef.current;
    const box = own.current;
    if (!list || !box) return;
    const left = box.getBoundingClientRect().left;
    const next = Array.from(list.querySelector('.lh')?.children ?? [], (cell) => {
      const bounds = cell.getBoundingClientRect();
      return {
        t: cell.textContent ?? '', n: cell.classList.contains('n'),
        l: Math.round(bounds.left - left), w: Math.round(bounds.width),
      };
    });
    setCells((was) => (JSON.stringify(was) === JSON.stringify(next) ? was : next));
  };
  // A column switched on or off moves the others, so measure after each render.
  useLayoutEffect(place);
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const observer = new ResizeObserver(place);
    observer.observe(list);
    return () => observer.disconnect();
  }, []);
  return <div class="lhout" ref={own} aria-hidden="true">{cells.map((cell) => (
    <span key={cell.t} class={cell.n ? 'n' : undefined} style={{ left: `${cell.l}px`, width: `${cell.w}px` }}>
      {cell.t}
    </span>
  ))}</div>;
}

export function qaRowTip(question: Question, label: string, hideResponse: boolean) {
  const note = qaRowDraft(question, hideResponse).showRowNote ? rowDraftNote(question) : '';
  return label && note ? `${label} · ${note}` : label || note;
}
