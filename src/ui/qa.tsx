import {
  closeQaOnEscape, draftSub, Heads, intoPanel, moveQaCursor, qaGridColumns, qaHeaderSpace, QaListHead,
  qaListClass, qaRowTip, renderQaOption, STATUS_LABEL, useQaDeleteReturn, useQaHeaderFit,
  useQaHeaderScroll, useShowQaPanel, type QaOptionProps,
} from './qaPageParts';
import { scopeHash } from '../app/conversations';
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { RefObject } from 'preact';
import { useAppState, useStore, fmtDate, useDismiss } from './hooks';
import { EditField, ReadOnlyContext } from './editField';
import { readQuestion, keepsUnsaved, unsavedText, unsavedBase, typedResponse } from '../app/fieldDrafts';
import { questionFieldCommit, type EditableQuestionField } from '../app/questionFields';
import { Icon } from './icons';
import { ChoiceCheck } from './moreMenu';
import { PageTop } from './deal';
import { sharedNumbers, nextQuestionNumber, showsResponder, workstreamForNew, type State }
  from '../app/state';
import {
  keepOpenQuestion, openQuestionFor, optionOff, pickableValues, qaEditorWorkstreams,
  positiveRowHeights, qaPageView, qaRowMark, visibleQaRows, selectedRowId, selectedRowIndex, undoKeptLine,
} from '../app/qaView';
import { settledQuestion } from '../app/settledView';
import { SettledLine, CloseThisQuestion } from './closeSettled';
import { ConflictView } from './conflict';
import { AskFirst, DialogHead } from './dialogs';
import { AskedFor } from './askedFor';
import {
  CreateQuestion, SetQuestionStatus, SetResponse, DeleteQuestion, RenumberQuestion,
} from '../app/commands/questions';
import { createdRecord } from '../app/createdRecord';
import { EditDeal } from '../app/commands/deals';
import { DiscardDraft } from '../app/commands/drafts';
import {
  canRequestDraft, draftAll, draftReplacesResponse, requestDraft, stopDraftAll, typingIn, useQuestionDraft,
} from '../app/drafting';
import { canSetQuestionStatus, isDraftStale } from '../domain/transitions';
import { Ref } from './ref';
import { withoutAbsentMarkers } from '../domain/cite';
import { visibleDeletedNotes } from '../app/deletedView';
import { WORKSTREAMS, type Question, type QuestionStatus } from '../domain/model';
import { AI_LABEL } from '../control';
import { MenuChoice, workstreamOptions } from './filterMenu';
import { wholeRows } from './pickList';
import { logOf } from '../app/qaLog';
import { lastImport } from '../app/commands/importQuestions';
import type { UndoImportDialog as UndoImportView } from '../app/windowUndoImport';
import { Modal } from './dialogs';
import { showQaLogUpdate } from './qaLogNotice';
import { showTip, hideTip } from './tip';
import { openResolve } from './resolve';
import { focusSearchResult } from './nav';
import { windowCatalog } from '../app/windowCatalog';

export { WORKSTREAMS };
const PRIORITIES = ['High', 'Medium', 'Low'];
export { STATUS_LABEL };
const QA_FILTER_LABEL = { ...STATUS_LABEL, all: 'All', changed: 'Changed', versions: 'Two Versions' };
export function QaPage({ dealId }: { dealId: string }) {
  const store = useStore(); const s = useAppState();
  const ro = useContext(ReadOnlyContext);                 // why nothing on this deal can be changed just now, if it cannot: what cannot be used is shown as off, with the reason on hover
  const d = s.deals[dealId];
  // the checklist too, where the deal has one: a question whose item it has settled is offered to be closed
  useEffect(() => { void store.loadDealWithChecklist(dealId); }, [dealId]);
  if (!d) return null;
  const load = s.dealLoad[dealId];
  const F = s.ui.qaFilter;
  const view = qaPageView(s, dealId, typedResponse);
  const { list, outsideFilter, selected: sel } = view;
  const hide = view.oneStatus ? { ...s.prefs.hideCols, status: true } : s.prefs.hideCols;
  // The table is always the full table: an open question goes across the top of the page instead (design G)
  const wide = true;
  // In the full table nothing is selected, so the keyboard has a place of its own: the row the arrows last reached.
  const [cursor, setCursor] = useState<string | null>(null);
  const at = selectedRowId(list, sel?.id ?? null, cursor);
  const listRef = useRef<HTMLDivElement>(null);
  // The page reopens as it was left, per deal: the pane open on its question, or closed. Kept with the person's other view choices.
  const [readyFor, setReadyFor] = useState<string | null>(null); const ready = readyFor === dealId;
  useLayoutEffect(() => {
    if (ready || load !== 'loaded') return;
    const saved = openQuestionFor(store.get(), dealId);
    if (saved) store.ui({ selectedQuestion: saved });
    setReadyFor(dealId);
  }, [ready, load, dealId]);
  useLayoutEffect(() => {                                  // with the frame that shows it, so leaving the page straight after closing cannot lose the change
    if (!ready) return;
    keepOpenQuestion(store, dealId, sel?.id ?? null);
  }, [ready, sel?.id, dealId]);
  useMarkSelectedLogSeen(store, sel?.id);
  const header = useQaHeaderScroll();
  const { big, rowH, shownFrom, shownTo, onScroll, reveal } = useQaRowWindow(
    listRef, list, F, sel?.id, header.tuckOn,
  );
  const { tuck } = header;
  useQaHeaderFit(listRef, list.length, header);
  useEffect(() => store.after(300, () => dispatchEvent(new Event('qa:fit'))), [tuck]);
  const twice = sharedNumbers(s, dealId);
  const mark = (r: Question) => qaRowMark(s, r, twice, outsideFilter);
  const tip = (r: Question) => qaRowTip(r, mark(r), hide.response);
  const select = (id: string) => store.ui({ selectedQuestion: id });
  const { focusRow, close } = useQaFocus(listRef, sel?.id ?? null, setCursor, s.ui.searchFocus);
  const escClose = (event: KeyboardEvent) => closeQaOnEscape(event, close);
  // the open question's place in the list, and a step to the one before or after it (the panel's arrows)
  const selAt = selectedRowIndex(list, sel?.id ?? null);
  const step = (by: number) => { const r = list[selAt + by]; if (r) select(r.id); };
  const back = useQaDeleteReturn(s.questions, sel?.id ?? null, select);
  useShowQaPanel(sel?.id);
  // opening or changing the open question re-flows the list: keep its row where the person can see it
  const onKey = (event: KeyboardEvent) => {
    const row = moveQaCursor(event, listRef.current, list, at);
    if (!row) return;
    if (sel) select(row.id);
    else setCursor(row.id);
    reveal(row.index);
    focusRow(row.id);
  };
  const cols = qaGridColumns(hide, wide);
  const showHeads = wide && load === 'loaded' && list.length > 0;
  // While the new question is being saved the detail pane still shows the previous one. It is made inert for
  // that moment so nothing typed lands in the wrong question — with a real backend the save takes a while.
  const [adding, setAdding] = useState(false);
  const add = async () => {
    if (adding) return;
    (document.activeElement as HTMLElement | null)?.blur?.();
    setAdding(true);
    const workstream = workstreamForNew(F.workstream);   // the one the list is filtered to
    const r = await store.dispatch(CreateQuestion, { dealId, text: '', workstream }, { idempotencyKey: 'qa-add' })
      .finally(() => setAdding(false));   // a rejection must not leave the question list inert (#1633)
    if (!r.ok) return;
    const qid = createdRecord(store.get(), r.value.opId, 'questions')?.id;
    // the filter is left as the person set it: the open question is listed whatever the filter, marked if outside it
    if (qid) { store.ui({ selectedQuestion: qid }); requestAnimationFrame(() => (document.querySelector('.det textarea.qtext') as HTMLElement | null)?.focus()); }
  };

  return (
    <div class={`home top wide qapage ${tuck ? 'tuck' : ''}`} style={tuck ? `--tuck:${tuck}px` : undefined}>
      <PageTop deal={d} route="qa" noAsk={!!sel} placeholder="Ask what is still open, or type / for commands" />
      {renderQaSelectedPanel({
        selected: sel, state: s, store, busy: adding, close, onKeyDown: escClose, index: selAt, list, step, back,
      })}
      <section class="tracker">
        <SettledLine dealId={dealId} />
        <QaTools dealId={dealId} view={view} ro={ro} onAdd={() => void add()} />
        {showHeads && <Heads listRef={listRef} />}
        <div class={qaListClass(hide, wide)} onKeyDown={sel ? escClose : undefined}>
          <div class="list" role="listbox" aria-label="Questions" ref={listRef}
            onKeyDown={onKey} onScroll={onScroll} style={`grid-template-columns:${cols}`}>
            {showHeads && <QaListHead hide={hide} />}
            {load === 'failed' ? <p class="loadfail" style="padding:16px 12px">Couldn’t load this deal’s questions. <button type="button" class="tundo" onClick={() => void store.retryDeal(dealId)}>Retry</button></p>
              : load !== 'loaded' ? Array.from({ length: 7 }, (_, i) => <div class="phrow" key={i}><i /><i /></div>)
            : <QaListRows hasQuestions={view.hasQuestions} list={list} big={big}
              shownFrom={shownFrom} shownTo={shownTo} rowH={rowH}
              options={{ store, s, dealId, hide, wide, outsideFilter, twice, at, selectedId: sel?.id,
                previous: d.qaLogs[0]?.last?.changed, mark, tip, select }} />}
          </div>
        </div>
      </section>
    </div>
  );
}

function renderQaSelectedPanel({ selected, state, store, busy, close, onKeyDown, index, list, step, back }: {
  selected: ReturnType<typeof qaPageView>['selected']; state: State; store: ReturnType<typeof useStore>;
  busy: boolean; close: () => void; onKeyDown: (event: KeyboardEvent) => void;
  index: number; list: Question[]; step: (by: number) => void; back: ReturnType<typeof useQaDeleteReturn>;
}) {
  if (!selected) return null;
  if (state.conflicts[selected.id]) {
    return <ConflictPanel key={selected.id} q={selected} busy={busy} onClose={close} onKeyDown={onKeyDown} />;
  }
  return <Detail q={selected} busy={busy} onClose={close} onKeyDown={onKeyDown}
    pos={index + 1} of={list.length} step={step} nextId={(list[index + 1] ?? list[index - 1])?.id ?? null}
    onDeleted={(id) => { back.current = { id, to: store.get().ui.selectedQuestion }; }} />;
}

type QaFilter = State['ui']['qaFilter'];

function useQaRowWindow(
  listRef: RefObject<HTMLDivElement | null>, list: Question[], F: QaFilter,
  selectedId: string | undefined, tuckOn: (list: HTMLElement) => void,
) {
  // A long list draws only the rows in view and a margin around them (deals run to 2,000 questions, and
  // drawing every row made opening one take a quarter of a second). Blank space above and below uses measured
  // row height. A hidden row holds each column's widest value so the widths stay fixed as the list scrolls.
  const LONG = 200, MARGIN = 30; const big = list.length > LONG;
  const rowH = useRef(58);
  const [win, setWin] = useState({ from: 0, to: 80 });
  const span = (top: number, height: number) => {
    const from = Math.max(0, Math.floor(top / rowH.current) - MARGIN);
    return { from, to: from + Math.ceil(height / rowH.current) + 2 * MARGIN };
  };
  const onScroll = () => {
    const l = listRef.current; if (!l) return; tuckOn(l); if (!big) return;
    const w = span(l.scrollTop, l.clientHeight);
    // At the top, always draw the first rows instead of leaving the space above them.
    const reachedTop = w.from === 0 && win.from !== 0;
    if (reachedTop || Math.abs(w.from - win.from) > MARGIN / 3) setWin(w);
  };
  /** the row at `i` drawn and scrolled into view, for the keyboard and for the open question */
  const reveal = (i: number) => {
    const l = listRef.current; if (!big || !l || i < 0) return;
    if (i >= win.from + 2 && i < win.to - 2) return;
    l.scrollTop = Math.max(0, i * rowH.current - l.clientHeight / 2); setWin(span(l.scrollTop, l.clientHeight));
  };
  const shownFrom = big ? Math.min(win.from, Math.max(0, list.length - 1)) : 0;
  const shownTo = big ? Math.min(list.length, win.to) : list.length;
  useMeasureQaRows(listRef, big, rowH, onScroll);
  // Filtering can clamp the scroll position without a scroll event. Recompute which rows are visible.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (big && list) setWin(span(list.scrollTop, list.clientHeight));
  }, [list.length, F.status, F.workstream, F.text, big]);
  useLayoutEffect(() => { if (selectedId) reveal(selectedRowIndex(list, selectedId)); }, [selectedId, big]);
  return { big, rowH, shownFrom, shownTo, onScroll, reveal };
}

function measureQaRow(row: HTMLElement) {
  return row.getBoundingClientRect().height;
}

// Measure once, so the height of the offscreen space stays stable as the list scrolls.
function useMeasureQaRows(
  listRef: RefObject<HTMLDivElement | null>, big: boolean, rowH: { current: number }, onScroll: () => void,
) {
  const measured = useRef(false);
  useLayoutEffect(() => {
    const l = listRef.current; if (!big || !l || measured.current) return;
    const heights = Array.from(l.querySelectorAll<HTMLElement>('.li:not(.vsize)'), measureQaRow);
    const hs = positiveRowHeights(heights);
    if (hs.length < 20) return;
    measured.current = true; rowH.current = hs.reduce((a, b) => a + b, 0) / hs.length; onScroll();
  });
}

function QaListRows({ hasQuestions, list, big, shownFrom, shownTo, rowH, options }: {
  hasQuestions: boolean; list: Question[]; big: boolean;
  shownFrom: number; shownTo: number; rowH: { current: number }; options: QaOptionProps;
}) {
  const { store, hide, wide } = options;
  return <>
    {list.length ? [
      ...(shownFrom ? [<QaRowSpace key="vtop" height={shownFrom * rowH.current} />] : []),
      ...visibleQaRows(list, shownFrom, shownTo).map((r) => renderQaOption(r, options)),
      ...(big ? [
        <QaRowSpace key="vend" height={(list.length - shownTo) * rowH.current} />,
        <Sizer key="vsize" list={list} wide={wide} hide={hide} />,
      ] : []),
    ] : <QaEmptyList hasQuestions={hasQuestions} store={store} filter={options.s.ui.qaFilter} />}
  </>;
}

function QaRowSpace({ height }: { height: number }) {
  return <div aria-hidden="true" style={{ height: `${height}px` }} />;
}

function QaEmptyList({ hasQuestions, store, filter }: {
  hasQuestions: boolean; store: ReturnType<typeof useStore>; filter: QaFilter;
}) {
  return <p class="emptyline" id="qa-empty" style="padding:28px 12px">{hasQuestions ? <>Nothing matches
    {filter.text || filter.workstream ? <>. <button type="button" class="linkb" id="qa-clear"
      onClick={() => store.ui({ qaFilter: { ...filter, text: '', workstream: '' } })}>Clear the filter</button>
    </> : '.'}</> : 'No questions yet.'}</p>;
}

const ACTIVE_QA_FILTER = '.trk-tools [data-qaf][aria-pressed="true"]';

function useMarkSelectedLogSeen(store: ReturnType<typeof useStore>, questionId?: string) {
  useEffect(() => {
    if (questionId) void windowCatalog(store).dispatch({ name: 'MarkQaLogSeen', input: { questionId } });
  }, [questionId]);
}

function focusQaRow(list: RefObject<HTMLDivElement | null>, id: string, afterClose: boolean) {
  requestAnimationFrame(() => {
    const row = list.current?.querySelector<HTMLElement>(`.li[data-q="${id}"]`);
    // #498: closing an out-of-filter Search result leaves a keyboard stop on the Q&A toolbar.
    const filter = afterClose ? document.querySelector<HTMLElement>(ACTIVE_QA_FILTER) : null;
    (row ?? filter)?.focus();
  });
}

// #498: move focus once the Search result has rendered, and return it to the list or toolbar on close.
function useQaFocus(
  list: RefObject<HTMLDivElement | null>, selectedId: string | null, setCursor: (id: string) => void,
  searchFocus: string | null,
) {
  const store = useStore();
  useLayoutEffect(() => {
    if (selectedId && searchFocus === selectedId) focusSearchResult(store, selectedId, intoPanel);
  }, [selectedId, searchFocus]);

  const focusRow = (id: string) => focusQaRow(list, id, false);
  const close = () => {
    if (!selectedId) return;
    setCursor(selectedId);
    store.ui({ selectedQuestion: null });
    focusQaRow(list, selectedId, true);
  };
  return { focusRow, close };
}

/**
 * The row of controls over the Q&A list. The filter shows Changed and Two versions while there are any (option
 * A). One row, never two (design.md): once the select and the Filter have shrunk as far as the design lets them and the
 * controls still run past the edge, it gives way a step at a time, as measured, in this order: the
 * workstream select narrows, the buttons take their short words, the select narrows again, the filter labels drop their counts
 * (each count goes to its label's tooltip), and the Filter field folds to a search button that opens it in a small menu.
 */
function QaTools({ dealId, view, ro, onAdd }: {
  dealId: string; view: ReturnType<typeof qaPageView>; ro: string | null | undefined; onAdd: () => void;
}) {
  const store = useStore();
  const F = useAppState().ui.qaFilter;
  const n = (x: number) => x.toLocaleString('en-US');
  const tools = useRef<HTMLDivElement>(null); const [lvl, setLvl] = useState(0); const [width, setWidth] = useState(0);
  useEffect(() => { const el = tools.current; if (!el) return; const ro = new ResizeObserver(() => setWidth(Math.round(el.getBoundingClientRect().width))); ro.observe(el); return () => ro.disconnect(); }, []);
  const shape = view.statuses.map(({ status }) => status).join();
  useLayoutEffect(() => { setLvl(0); }, [width, shape]);           // start again from the full row whenever the room or the choices change
  useLayoutEffect(() => {                                          // then give way a step at a time until it fits
    // the row never wraps (the select, then the Filter, shrink first), so what it no longer holds runs past its right
    // edge; at the later steps the select may shrink further, and below #430's floor (64px) that counts as not fitting too
    const el = tools.current; if (!el || lvl >= 5) return;
    const ws = el.querySelector('#qa-ws.named');      // the filter button narrows only while it shows a name
    if (el.scrollWidth > el.clientWidth + 1 || (ws && ws.getBoundingClientRect().width < 63.5)) setLvl(lvl + 1);
  });
  const [find, setFind] = useState(false); useDismiss(find, () => setFind(false), '.findwrap');
  const set = (f: Partial<State['ui']['qaFilter']>) => store.ui({ qaFilter: { ...F, ...f } });
  const field = (id?: string) => <input class="field grow" id={id} placeholder="Filter" aria-label="Filter questions" value={F.text} onInput={(e) => set({ text: (e.currentTarget as HTMLInputElement).value })} />;
  return (
    <div class="trk-head"><div class={`trk-tools sq${lvl}`} ref={tools}>
      <div class="seg">
        {view.statuses.map(({ status, count }) => {
          const label = QA_FILTER_LABEL[status];
          return <button type="button" key={status} class={F.status === status ? 'on' : ''}
            aria-pressed={F.status === status} data-qaf={status} onClick={() => set({ status })}
            title={count != null && lvl >= 4 ? `${n(count)} ${label.toLowerCase()}` : undefined}>
            {count != null && lvl < 4 ? `${label} ${n(count)}` : label}
          </button>;
        })}
      </div>
      <WorkstreamFilter names={view.workstreams} />
      {lvl < 5 ? field() : <span class="findwrap">
        <button type="button" class={`btn sm ico ${find || F.text ? 'on' : ''}`} id="qa-find" aria-label="Filter" title={F.text ? `Filter: ${F.text}` : 'Filter'} aria-haspopup="menu" aria-expanded={find} onClick={() => setFind(!find)}><Icon name="search" size={16} /></button>
        {find && <div class="colmenu glass findmenu" data-menu>{field('qa-findtext')}</div>}
      </span>}
      <span class="qacts">{view.showResolve ? <button type="button"
        class="btn sm" id="qa-resolve" title="Choose a version for each, one after another"
        onClick={() => openResolve(store, dealId)}>Resolve</button> : <DraftAllButton dealId={dealId}
        eligible={view.draftable} />}<span class="needs"
        title={ro ?? undefined}><button class="btn sm" type="button" id="qa-add" disabled={!!ro} title={ro ?? undefined}
        onClick={onAdd}><span class="long">Add Question</span><span class="short">Add</span></button></span><MoreMenu
        dealId={dealId} hasQuestions={view.hasQuestions} /></span>
    </div></div>
  );
}

/**
 * The workstream filter: the filter button Findings has, opening a menu of the workstreams, in
 * place of a dropdown. With one chosen, the button shows its name in the "on" look, cut short with its tooltip if long.
 */
function WorkstreamFilter({ names }: { names: string[] }) {
  const store = useStore(); const F = useAppState().ui.qaFilter;
  const [open, setOpen] = useState(false); useDismiss(open, () => setOpen(false), '.trk-tools .wsfilter');
  const tip = F.workstream ? `Workstream: ${F.workstream}` : 'Workstream';
  const pick = (workstream: string) => { setOpen(false); store.ui({ qaFilter: { ...F, workstream } }); };
  return (
    <span class="fwrap wsfilter">
      <button type="button" id="qa-ws" class={`btn sm ${F.workstream ? 'on named' : 'ico'}`} aria-haspopup="menu"
        aria-expanded={open} aria-label={tip} title={tip} onClick={() => setOpen(!open)}>
        <Icon name="filter" size={14} />{F.workstream && <span class="wsname">{F.workstream}</span>}
      </button>
      {open && <div class="colmenu glass wsmenu" data-menu>
        <MenuChoice title="Workstream" name="qa-ws" options={workstreamOptions(names)} value={F.workstream}
          onPick={pick} long pinLast />
      </div>}
    </span>
  );
}

/** The ⋯ menu: import and its undo, export, and which columns the list shows. */
export function MoreMenu({ dealId, hasQuestions }: { dealId: string; hasQuestions: boolean }) {
  const store = useStore(); const s = useAppState(); const ro = useContext(ReadOnlyContext);   // read-only: what brings changes in is off
  const [open, setOpen] = useState(false); const wrap = useRef<HTMLSpanElement>(null);
  useDismiss(open, () => setOpen(false), '.colwrap');
  const hide = s.prefs.hideCols;
  const log = logOf(store, dealId);
  const openDialog = (kind: 'importQa' | 'exportQa' | 'deleted' | 'undoImport') => {
    wrap.current?.querySelector('button')?.focus();
    setOpen(false);
    if (kind === 'importQa') void windowCatalog(store).dispatch({ name: 'SelectQaImport', input: { dealId } });
    else if (kind === 'undoImport') {
      void windowCatalog(store).dispatch({ name: 'PreviewUndoLastImport', input: { dealId } });
    } else store.ui({ dialog: { kind, dealId } });
  };
  return (
    <span class="colwrap" ref={wrap}>
      <button class={`btn sm ico ${open ? 'on' : ''}`} type="button" id="qa-cols" aria-label="More" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}><Icon name="more" size={16} /></button>
      {open && <div class="colmenu glass" id="colmenu" role="menu">
        <button type="button" class="mi" role="menuitem" id="qa-import" disabled={!!ro} title={ro ?? undefined}
          onClick={() => openDialog('importQa')}>Import Q&A Log…</button>
        {s.can.qaLogs && <div class="mirow"><button type="button" class="mi" role="menuitem" id="qa-log"
          onClick={() => {
            setOpen(false);
            void showQaLogUpdate(store, dealId);
          }}>Update Q&A Log</button>
          {log && <button type="button" class="fb" role="menuitem" id="qa-logdir" aria-label="Log folder"
            aria-description={logPath(log)}
            onMouseEnter={(e) => showTip(e.currentTarget as HTMLElement, logPath(log))}
            onMouseLeave={(e) => hideTip(e.currentTarget as HTMLElement)}
            onClick={() => {
              setOpen(false);
              void windowCatalog(store).dispatch({ name: 'ChooseLogFolder', input: { dealId } }).then((r) => {
                if (!r.ok) store.toast(r.error.message, 'warn');
              });
            }}><Icon name="folder" size={16} /></button>}</div>}
        <button type="button" class="mi" role="menuitem" id="qa-export" disabled={!hasQuestions}
          onClick={() => openDialog('exportQa')}>Export Q&A Log…</button>
        {/* the seldom used ways back, apart from Import so neither is pressed for the other */}
        <div class="msep" />
        <button type="button" class="mi" role="menuitem" id="qa-deleted"
          disabled={!!ro || !visibleDeletedNotes(s, dealId).length} title={ro ?? undefined}
          onClick={() => openDialog('deleted')}>Deleted…</button>
        {/* this PC's last import into the deal, at any time after, once confirmed */}
        <button type="button" class="mi" role="menuitem" id="qa-unimport" disabled={!!ro || !lastImport(s, dealId)}
          title={ro ?? undefined} onClick={() => openDialog('undoImport')}>Undo Last Import…</button>
        <div class="msep" /><div class="mlbl">Show in the List</div>
        <div class="mcols">{([['priority', 'Priority'], ['askedBy', 'Submitted By'], ['response', 'Response'],
          ['status', 'Status'], ['respondedBy', 'Responded By'], ['responded', 'Response Date']] as
          const).map(([k, l]) => <label key={k}><input type="checkbox" data-col={k} checked={!hide[k]}
          onChange={(e) => {
            // Take the choice before the write: a retry after a refused write runs after the box re-renders.
            const hidden = !(e.currentTarget as HTMLInputElement).checked;
            store.setPrefs(({ hideCols }) => ({ hideCols: { ...hideCols, [k]: hidden } }));
          }} /><span>{l}</span></label>)}</div>
      </div>}
    </span>
  );
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
/**
 * "Undo the last import?" (a confirmation, not an Undo afterwards). It says what will happen before
 * anything changes: how many questions go to Deleted, how many come back as they were, and which questions changed since
 * and stay as they are. Keep the import has the focus.
 */
export function UndoImportDialog({ view }: { view: UndoImportView }) {
  const store = useStore();
  const receipt = 'receipt' in view ? view.receipt : undefined;
  const close = () => store.ui({ dialog: null });
  const go = () => {
    if (receipt) void windowCatalog(store).confirm(receipt, { kind: 'approve' });
  };
  const removed = 'receipt' in view && view.removed
    ? `${count(view.removed, 'question goes', 'questions go')} to Deleted` : '';
  const asBefore = 'restored' in view && view.restored === 1 ? 'it was' : 'they were';
  const restored = 'restored' in view && view.restored
    ? `${count(view.restored, 'question comes', 'questions come')} back as ${asBefore}` : '';
  const impact = removed && restored ? `${removed} and ${restored}` : removed || restored;
  const what = 'error' in view ? view.error : `${impact}.`;
  const named = 'named' in view ? view.named : [];
  return (
    <Modal onClose={close} label="Undo the last import?" blur className="sdlg dddlg">
      <DialogHead title="Undo the last import?" onClose={close} />
      <p class="ddtext" id="ui-what">{what}</p>
      {named.length > 0 && <p class="ddtext" id="ui-kept">{undoKeptLine(named)}</p>}
      {/* refused, there is nothing to choose: the × closes it, as every dialog (design.md; #1069) */}
      {receipt && <div class="xfoot"><span class="grow" />
        <button type="button" class="btn sm" id="ui-keep" data-autofocus onClick={close}>Keep the Import</button>
        <button type="button" class="btn sm pri" id="ui-go" onClick={() => void go()}>Undo Import</button>
      </div>}
    </Modal>
  );
}

/** where the log is, as the folder writes its paths */
const logPath = (l: { folder: string; file: string }) => `${l.folder}${l.folder.includes('\\') ? '\\' : '/'}${l.file}`;
/** a question in two versions, in the panel's place: its number over its title, as in the Resolve dialog, and the
 * stepper through the deal's other questions in two versions */
function ConflictPanel({ q, busy, onClose, onKeyDown }: {
  q: Question; busy: boolean; onClose: () => void; onKeyDown: (e: KeyboardEvent) => void;
}) {
  const s = useAppState();
  return (
    <section class="det qpanel conflict glass" inert={busy}
      aria-label={`Q${q.n}`} tabIndex={-1} onKeyDown={onKeyDown}>
      <ConflictView conflict={s.conflicts[q.id]} tail={<CloseDetail onClose={onClose} />} label={`Q${q.n}`} stepper />
    </section>
  );
}

/** Closes the detail pane and gives the list the whole width again. */
function CloseDetail({ onClose }: { onClose: () => void }) {
  return <button type="button" class="btn sm ico detx" id="q-close" aria-label="Close" title="Close (Esc)" onClick={onClose}><Icon name="close" size={14} /></button>;
}

/**
 * A choice in the open question's header (Status, Workstream, Priority): a button that opens a list of its options
 * (Status first, then the other two the same way). Each was a native select, where the first arrow press changed
 * the value and saved it. Here the first arrow (or Enter or Space) only opens the list, at the current value; the arrows
 * then move through it, Enter or Space picks, and Escape closes it unchanged. The focus stays on the button throughout (the
 * list's options are pointed to with aria-activedescendant). Tab or a click elsewhere also closes the list unchanged.
 * `name` is the id of the button; its list is `${list}list` and each option `${list}-${slug of its value}` (`list` is `name`
 * unless given: Status keeps the ids it had, q-stlist and q-st-open).
 */
export type PickOption = { v: string; text: string; off?: boolean };
export type PickProps = {
  name: string; list?: string; label: string; value: string; options: PickOption[]; ro: string | null;
  onPick: (v: string) => void; wrap: string; cls: string; title?: string;
  /** an arrow after the value, so it reads as a choice and not a badge */
  chev?: boolean;
  /** the list's right edge under the button's, for a pick at the right end of a row (Deal status) */
  end?: boolean;
  children?: preact.ComponentChildren;
};
/** The app's own pick list: a capsule that opens a list of choices, used for a question's details and Deal status. */
export function Pick(props: PickProps) {
  const { name, list: lid = name, label, value, options, ro, onPick, wrap, cls, title, chev, end, children } = props;
  const [hi, setHi] = useState<string | null>(null);   // the option the list has reached; null while the list is shut
  // (stepping to another question shuts the list: Detail draws its panel afresh for each question, by its key)
  const btn = useRef<HTMLButtonElement>(null); const list = useRef<HTMLDivElement>(null);
  const off = (x: string) => optionOff(options, x);
  const can = pickableValues(options);
  const pick = (x: string) => { setHi(null); if (x !== value) onPick(x); };
  const onKeyDown = (e: KeyboardEvent) => {
    const k = e.key;
    if (hi === null) { if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(k)) { e.preventDefault(); setHi(value); } return; }
    if (k === 'Escape') { e.preventDefault(); e.stopPropagation(); setHi(null); return; }   // shuts the list only: the panel stays open
    if (k === 'Enter' || k === ' ') { e.preventDefault(); if (!off(hi)) pick(hi); return; }
    if (k === 'Tab') { setHi(null); return; }
    const at = can.indexOf(hi);   // -1 if the list opened on a value that cannot be picked now: the first arrow goes to an end
    const to = k === 'Home' ? 0 : k === 'End' ? can.length - 1 : k === 'ArrowDown' ? (at < 0 ? 0 : Math.min(can.length - 1, at + 1)) : k === 'ArrowUp' ? (at < 0 ? can.length - 1 : Math.max(0, at - 1)) : null;
    if (to !== null) { e.preventDefault(); setHi(can[to]); }
  };
  // Option ids from their values ("Environmental & social" is q-ws-environmental-social; the empty value is "none"); two
  // values that come out the same (custom workstreams can) are told apart by their place in the list.
  const seen = new Set<string>();
  const ids = options.map((o, i) => { let id = `${lid}-${o.v.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'none'}`; if (seen.has(id)) id += `-${i}`; seen.add(id); return id; });
  // The list hangs under the button from whatever it is placed in. Workstream and Priority sit among the header's details,
  // which clip what overflows them, so their wrapper is not positioned and the list is placed from the header instead.
  useLayoutEffect(() => {
    const l = list.current; const b = btn.current; const p = l?.offsetParent as HTMLElement | null; if (!l || !b || !p) return;
    placeUnder(l, b, p, !!end);
    // a list too long for its height (many workstreams) scrolls and shows whole rows only, as the firm's pick lists do
    const sc = l.querySelector<HTMLElement>('.scroll'); if (sc) wholeRows(sc);
  }, [hi !== null]);
  // the option the arrows reach stays in view when the list is long enough to scroll (a deal with many workstreams)
  useLayoutEffect(() => { const l = list.current?.querySelector<HTMLElement>('.scroll'); const r = hi === null ? null : l?.querySelector<HTMLElement>('[aria-selected="true"]'); if (!l || !r) return; if (r.offsetTop < l.scrollTop) l.scrollTop = r.offsetTop; else if (r.offsetTop + r.offsetHeight > l.scrollTop + l.clientHeight) l.scrollTop = r.offsetTop + r.offsetHeight - l.clientHeight; }, [hi]);
  const hiAt = options.findIndex((o) => o.v === hi); const none = options.findIndex((o) => o.v === '');
  const option = (o: PickOption, i: number) => (
    // the list opens at the chosen option: it is marked as chosen, not lit as reached, until the arrows move on
    // (the chosen row is told apart from the one under the pointer, which :hover still lights)
    <div key={o.v} class={`mi ${o.v === hi && hi !== value ? 'hi' : ''} ${o.v === value ? 'on' : ''}`} role="option"
      id={ids[i]} aria-selected={o.v === hi} aria-disabled={o.off || undefined}
      aria-setsize={options.length} aria-posinset={i + 1}
      onPointerMove={() => { if (!o.off && o.v !== hi) setHi(o.v); }} onClick={() => { if (!o.off) pick(o.v); }}>
      <span>{o.text}</span><ChoiceCheck on={o.v === value} />
    </div>);
  return (
    <span class={wrap}>
      <button type="button" class={cls} id={name} ref={btn} role="combobox" aria-label={label} aria-haspopup="listbox" aria-controls={`${lid}list`} aria-expanded={hi !== null} aria-activedescendant={hiAt >= 0 ? ids[hiAt] : undefined}
        value={value} disabled={!!ro} title={ro ?? title} onClick={() => setHi(hi === null ? value : null)} onKeyDown={onKeyDown}
        onKeyUp={(e) => { if (e.key === ' ') e.preventDefault(); }}   /* a button acts on Space as the key comes up: the keydown above has already done it */
        onBlur={() => setHi(null)}>{children}<span class="pv">{options.find((o) => o.v === value)?.text ?? value}</span>{chev && <span class="chev"><Icon name="chev" size={13} /></span>}</button>
      {hi !== null && <div class="colmenu glass stlist" id={`${lid}list`} ref={list} role="listbox" aria-label={label} onPointerDown={(e) => e.preventDefault()}>   {/* a click in the list keeps the focus on the button */}
        {/* the choices scroll; a "No …" option (the empty value) stays in view at the foot, under a rule */}
        {/* the wrapper and the rule are layout only: to a screen reader it stays one list of options, counted as one */}
        <div class="scroll" role="none">{options.map((o, i) => o.v !== '' && option(o, i))}</div>
        {none >= 0 && <><div class="msep" aria-hidden="true" />{option(options[none], none)}</>}
      </div>}
    </span>
  );
}

/** Hangs a pick's list 6px under its button, from the box it is placed in, by its left edge or (`end`) its right. */
function placeUnder(list: HTMLElement, button: HTMLElement, box: HTMLElement, end: boolean) {
  const b = button.getBoundingClientRect();
  const p = box.getBoundingClientRect();
  const left = end ? b.right - list.offsetWidth : b.left;
  list.style.left = `${left - p.left - box.clientLeft}px`;
  list.style.top = `${b.bottom - p.top - box.clientTop + 6}px`;
}

/**
 * The open question, across the top of the Q&A page in place of the ask box (design G).
 * The header holds what it is, its details and what can be done with it, the details running onto further lines when they
 * do not fit; under it the question on the left and the response on the right, in the same type, each right under its own
 * label. The panel is sized so that each column ends on a
 * whole line, and a longer question or response scrolls in its own place.
 */
function Detail({ q, busy, onClose, onKeyDown, pos, of, step, nextId, onDeleted }: { q: Question; busy?: boolean; onClose: () => void; onKeyDown: (e: KeyboardEvent) => void; pos: number; of: number; step: (by: number) => void; nextId: string | null; onDeleted: (id: string) => void }) {
  const store = useStore(); const s = useAppState(); const ro = useContext(ReadOnlyContext); const nav = useNavRoom(q.id); const panel = usePanelFit<HTMLElement>(q.id);   // the header's lines are known before the panel is sized
  const field = (name: EditableQuestionField) => questionFieldCommit(store, q, name);
  const setStatus = (status: QuestionStatus) => void store.dispatch(SetQuestionStatus, { dealId: q.dealId, questionId: q.id, status });
  // Delete asks first; an ask left open for another question is not carried over to this one
  const [asking, setAsking] = useState(false); useLayoutEffect(() => setAsking(false), [q.id]);
  // the Delete button goes with the question: the focus it held goes to the list, not to nowhere
  const del = async () => { const r = await store.dispatch(DeleteQuestion, { dealId: q.dealId, questionId: q.id }, { idempotencyKey: 'qdel-' + q.id }); const on = store.get().ui.selectedQuestion; if (r.ok && nextId && store.get().questions[nextId] && (on === q.id || !on || !store.get().questions[on])) store.ui({ selectedQuestion: nextId });   /* only if the person is still on the deleted question: one they opened while the delete was saving stays open */   /* the panel stays open on the neighboring question; with none left it closes */
    if (r.ok) onDeleted(q.id);
    if (r.ok) requestAnimationFrame(() => { if (!document.activeElement || document.activeElement === document.body) (document.querySelector<HTMLElement>('.md .li[tabindex="0"]') ?? document.getElementById('view'))?.focus({ preventScroll: true }); }); };
  const prov = q.response && q.provenance && q.provenance.origin !== 'human' ? (q.provenance.origin === 'ai' ? `Drafted by ${AI_LABEL}` : 'From a conversation') : '';
  // What the response box holds, saved or not, as the box last said. A draft is not offered, and a waiting draft does not
  // take the box's place, while it holds text, so typed work is never hidden behind a draft or written over one.
  // What the box said is for this showing of this question only: `visit` counts the questions shown, so nothing said on an
  // earlier visit (or by a box going away after the next question is shown) carries over.
  const shownId = useRef(q.id); const visit = useRef(0);
  if (shownId.current !== q.id) { shownId.current = q.id; visit.current++; }
  const [box, setBox] = useState({ id: q.id, v: 0, text: '', over: '', elsewhere: false, focused: false });
  const mine = (b: typeof box) => b.id === q.id && b.v === visit.current;
  const holds = (mine(box) && !!box.text.trim()) || typedResponse(q);
  /** what the box holds now, saved or not: what a draft asked for starts from, and what Use as response would replace */
  const typed = mine(box) ? box.text : (typedResponse(q) ? unsavedText(`${q.id}:response`)! : q.response);
  const typedOver = mine(box) ? box.over : (typedResponse(q) ? unsavedBase(`${q.id}:response`) ?? q.response : q.response);   // the response it was typed over
  // The box also stays while it has the focus, emptied or not: a draft taking its place there would take the next keys typed.
  const drafting = !!q.draft && !q.response.trim() && !holds && !(mine(box) && box.focused);
  // A draft goes under the box while there is a response or text in it, so both are in sight. In an
  // empty box with the focus it waits, as above, until the box is left
  const stacked = !!q.draft && !drafting && (holds || !!q.response.trim());
  const offer = canRequestDraft(q) && !q.draft;   // Draft from documents, with the box empty or not
  const left = useRef(false);   // the box was left empty with a draft waiting: the draft takes its place, and the focus does not go to its buttons
  // a draft held back while the empty box has the focus still says so on the label line
  const sub = drafting || (q.draft && !stacked) ? draftSub(q) : prov;
  // who responded and when gives way while a draft is offered or waiting: Draft from documents takes its place on the label line
  const answered = showsResponder(q);
  // Responded by and its date show once filled, or while text typed in them is kept unsaved; empty, they
  // show only while the Response line is pointed at or has the focus, so they can still be typed in. Once shown for a
  // question they stay until another question opens, so a field emptied while in use (by the person, or by another PC) never
  // vanishes under the typing, and text kept as it unmounts is never left out of sight.
  const byFor = useRef('');
  if (q.respondedBy || q.responded || keepsUnsaved(`${q.id}:respondedBy`) || keepsUnsaved(`${q.id}:responded`)) byFor.current = q.id;
  const showBy = byFor.current === q.id;
  // the panel is drawn afresh for the question stepped to, and the arrow pressed goes with the old one: the focus goes to
  // the same arrow on the new panel, or to the other arrow when this one has reached the end of the list
  const go = (by: number) => { step(by); requestAnimationFrame(() => { if (document.activeElement && document.activeElement !== document.body) return; const [same, other] = (by > 0 ? ['#q-next', '#q-prev'] : ['#q-prev', '#q-next']).map((sel) => document.querySelector<HTMLButtonElement>(sel)); (same && !same.disabled ? same : other)?.focus(); }); };
  // What can be done with the response changes under the focus when a draft is asked for, arrives, is discarded or is put
  // back by Undo, and the button that had the focus goes. The focus goes to the first of the buttons shown now, or to the
  // panel while there are none (a draft being written), not to the page. Moving to another question is not such a change.
  const area = q.draft ? `${drafting ? 'draft' : 'under'} ${q.draft.status} ${isDraftStale(q)}` : `response ${offer}`;
  const shownArea = useRef({ id: q.id, area });
  useLayoutEffect(() => {
    const was = shownArea.current; shownArea.current = { id: q.id, area };
    const fromBox = left.current; left.current = false;
    if (was.id !== q.id || was.area === area) return;
    const a = document.activeElement; if (a && a !== document.body && a !== panel.current && a.isConnected) return;   // the panel only holds the focus while there is nothing else
    // a draft that takes the place of a box just left gets no focus on its buttons, so a key meant for the box never takes it
    ((fromBox ? null : panel.current?.querySelector<HTMLElement>('.qright .racts button:not(:disabled)')) ?? panel.current)?.focus({ preventScroll: true });
  }, [q.id, area]);

  const settled = settledQuestion(s, q);
  return (
    <section class="det qpanel glass" key={q.id} inert={busy} aria-busy={busy} aria-label={`Q${q.n}`} ref={panel} tabIndex={-1} onKeyDown={onKeyDown}>
      <div class="qph">
        {/* Q1, the status and the details: details that do not fit on the top line go onto lines under it, from the left edge */}
        <div class="qlead">
          <span class="n">Q{q.n}</span>
          <Pick name="q-status" list="q-st" label="Status" wrap="stpick" cls="stsel" chev value={q.status} ro={ro} onPick={(v) => setStatus(v as QuestionStatus)}
            options={(['open', 'answered', 'closed'] as const).map((x) => ({
              v: x, text: STATUS_LABEL[x], off: !canSetQuestionStatus(q, x),
            }))} />
          {/* the details: each still a choice, shown as plain values with an icon for what they are */}
          <div class="qprops">
            {/* the deal's own workstreams (an imported log keeps the other side's) after the app's, as the table's filter lists them */}
            <Pick name="q-ws" label="Workstream" wrap="qpick" cls="qp" chev title="Workstream" value={q.workstream}
              ro={ro} onPick={(value) => void field('workstream')(value)} options={[
                ...qaEditorWorkstreams(s, q.dealId).map((name) => ({ v: name, text: name })),
                { v: '', text: 'No workstream' },
              ]}><Icon name="tag" size={14} /></Pick>
            <Pick name="q-pr" label="Priority" wrap="qpick" cls="qp" chev title="Priority" value={q.priority} ro={ro} onPick={(v) => void field('priority')(v)} options={PRIORITIES.map((w) => ({ v: w, text: w }))}><Icon name="flag" size={14} /></Pick>
            <EditField keep={`${q.id}:askedBy`} read={readQuestion(q.id, 'askedBy')} label="Submitted by" placeholder="Submitted by" className="edit inl" cap={{ cls: 'qp lift', title: 'Submitted by', icon: <Icon name="user" size={14} /> }} value={q.askedBy} rev={q.rev} commit={field('askedBy')} />
            <EditField keep={`${q.id}:received`} read={readQuestion(q.id, 'received')} label="Received" type="date" placeholder="Received" className="dedit" cap={{ cls: 'qp', title: 'Received', icon: <Icon name="cal" size={14} /> }} value={q.received} rev={q.rev} commit={field('received')} />
          </div>
        </div>
        {/* the buttons on the right of the top line; the details' lines run under them (useNavRoom) */}
        <div class="qnav" ref={nav}>
          {/* en-US grouping at deal scale ("2 of 2,000"), as the table's counts */}
          {of > 1 && <span class="qpos">{pos.toLocaleString('en-US')} of {of.toLocaleString('en-US')}</span>}
          <button type="button" class="btn sm ico" id="q-prev" aria-label="Previous question" disabled={pos <= 1} onClick={() => go(-1)}><Icon name="chevup" size={15} /></button>
          <button type="button" class="btn sm ico" id="q-next" aria-label="Next question" disabled={pos >= of} onClick={() => go(1)}><Icon name="chev" size={15} /></button>
          {/* Delete before Discuss, so it is never next to Close */}
          <span class="needs" title={ro ?? undefined}><button type="button" class="btn sm ico del"
            aria-label="Delete question" disabled={!!ro} title={ro ?? 'Delete'}
            onClick={() => setAsking(true)}><Icon name="trash" size={15} /></button></span>
          <a class="btn sm" id="q-discuss"
            href={`#${scopeHash({ kind: 'question', dealId: q.dealId, questionId: q.id })}`}>Discuss</a>
          <CloseDetail onClose={onClose} />
        </div>
      </div>
      {sharedNumbers(s, q.dealId).has(q.n) && <p class="loadfail qwarn" id="q-samenumber" role="status">Another question is also numbered {q.n}. <button type="button" class="linkb" id="q-renumber" onClick={() => void store.dispatch(RenumberQuestion, { dealId: q.dealId, questionId: q.id }, { idempotencyKey: 'renumber-' + q.id })}>Make this one Q{nextQuestionNumber(s, q.dealId)}</button></p>}
      <div class="qcol qleft">
        <div class="qlbl">Question<AskedFor q={q} /></div>
        <EditField keep={`${q.id}:text`} read={readQuestion(q.id, 'text')} label="Question" multiline className="qtext" placeholder="Type the question" value={q.text} rev={q.rev} commit={field('text')} />
      </div>
      <div class="qcol qright">
        <div class="qlbl">Response{sub && <span class="sub">{sub}</span>}
          {answered && !drafting && <span class={`sub by${showBy ? '' : ' unfilled'}`}><EditField
            keep={`${q.id}:respondedBy`} read={readQuestion(q.id, 'respondedBy')} label="Responded by"
            placeholder="Responded By" className="edit inl" cap={{ cls: 'lift', icon: <Icon name="user" size={14} /> }}
            value={q.respondedBy} rev={q.rev} commit={field('respondedBy')} /><EditField
            keep={`${q.id}:responded`} read={readQuestion(q.id, 'responded')} label="Date" type="date" className="dedit"
            cap={{ icon: <Icon name="cal" size={14} /> }} value={q.responded} rev={q.rev}
            commit={field('responded')} /></span>}
          <span class="grow" />
          {drafting ? <DraftActions q={q} typed="" over={q.response} />
            : (offer || settled) && <span class={`racts ${offer && settled ? 'two' : ''}`}>{offer && <span class="needs"
              title={ro ?? undefined}><button type="button" class="btn sm" id="q-draft" disabled={!!ro}
              title={ro ?? 'Draft from Documents'} aria-label="Draft from Documents"
              onClick={() => requestDraft(store, q)}><span class="long">Draft from Documents</span><span
              class="short">Draft</span></button></span>}{settled && <CloseThisQuestion q={q} ro={ro}
              settled={settled} />}</span>}
        </div>
        {/* the box keeps one place in the tree whether a draft is under it or not, so it is never drawn afresh mid-typing */}
        {drafting ? <DraftBox q={q} />
          : <div class={`qstack${stacked ? ' stacked' : ''}`}><span class="rtyping" onFocusCapture={() => { typingIn.add(q.id); left.current = false; setBox((b) => ({ id: q.id, v: visit.current, text: mine(b) ? b.text : '', over: mine(b) ? b.over : q.response, elsewhere: mine(b) && b.elsewhere, focused: true })); }}
              onBlurCapture={() => { typingIn.delete(q.id); left.current = !!q.draft && !q.response.trim() && !holds; setBox((b) => (mine(b) ? { ...b, focused: false } : b)); }}><EditField keep={`${q.id}:response`} read={readQuestion(q.id, 'response')} label="Response" multiline className="rtext" placeholder="Type the response" value={q.response} rev={q.rev} onText={(text, over, elsewhere) => setBox((b) => (mine(b) && b.text === text && b.over === over && b.elsewhere === elsewhere ? b : { id: q.id, v: visit.current, text, over, elsewhere, focused: mine(b) && b.focused }))} commit={(v, over) => store.dispatch(SetResponse, { dealId: q.dealId, questionId: q.id, response: v }, { quiet: true, over })} /></span>
            {stacked && <><div class="qlbl qlbl2"><span class="sub">{stackLabel(q)}</span><span class="grow" /><DraftActions q={q} typed={typed} over={typedOver} elsewhere={mine(box) && box.elsewhere} /></div><DraftBox q={q} /></>}</div>}
      </div>
      {q.received && <span class="sr-only">{fmtDate(q.received)}</span>}
      {asking && <AskFirst ask={`Delete Q${q.n}?`} go="Delete" why="It can be restored from Deleted" onKeep={() => setAsking(false)} onGo={() => { setAsking(false); void del(); }} />}
    </section>
  );
}

/** What the label over a draft under the response box says. */
function stackLabel(q: Question): string {
  const d = q.draft!;
  if (d.status === 'pending') return 'Drafting';
  return d.status === 'found' && isDraftStale(q) ? 'Drafted for the previous wording' : 'Draft Response';
}

/** A waiting draft, in the response's place: dashed, as it is not the response until a person takes it. */
function DraftBox({ q }: { q: Question }) {
  const d = q.draft!;
  if (d.status === 'pending') return <div class="draft pending"><div class="rbox"><span class="dots"><i /><i /><i /></span></div></div>;
  if (d.status === 'failed') return <div class="draft nf" id="q-draft-failed" role="status"><div class="rbox"><p>Couldn’t draft a response. Nothing was changed.</p></div></div>;
  if (d.status === 'none') return <div class="draft nf"><div class="rbox"><p>Nothing in the indexed documents answers this question.</p></div></div>;
  return <div class={`draft ${isDraftStale(q) ? 'stale' : ''}`}><div class="rbox">
    <Ref text={withoutAbsentMarkers(d.text, d.sources)} sources={d.sources} className="dtext" above />
  </div></div>;
}

/**
 * What can be done with a waiting draft: beside the Response label, where the eye already is, or beside the Draft label under
 * the box. `typed`: what the response box holds, saved or not. A draft asked for again starts from it, and Use as response
 * asks before it replaces it: the text is saved first, so Undo brings it back. `over`: the response
 * the text was typed over, so a change made elsewhere since is never written over unasked.
 */
function DraftActions({ q, typed, over, elsewhere = false }: {
  q: Question; typed: string; over: string; elsewhere?: boolean;
}) {
  const store = useStore();
  const ro = useContext(ReadOnlyContext);
  // what the box held, and what it was typed over, when the person was asked: the confirm replaces that and nothing else, so a
  // coworker's change that syncs in while it waits is never written over. A change to the question takes the ask back.
  const [ask, setAsk] = useState<null | { typed: string; over: string; rev: number }>(null);
  useEffect(() => { if (ask && ask.rev !== q.rev) setAsk(null); }, [q.rev]);
  const d = q.draft!;
  const redraft = () => requestDraft(store, q);
  const discard = () => void store.dispatch(DiscardDraft, { dealId: q.dealId, questionId: q.id }, { idempotencyKey: 'discard-' + q.id });
  const use = async (asked: null | { typed: string; over: string }) => {
    setAsk(null);
    const result = await useQuestionDraft(store, q, asked ? { ...asked, elsewhere } : undefined);
    if (result.kind === 'responseChanged') {
      store.toast('The response was changed elsewhere, so the draft wasn’t used. Nothing was changed.', 'warn');
    } else if (result.kind === 'textNotSaved') {
      store.toast('Your text couldn’t be saved, so the draft wasn’t used. Nothing was changed.', 'warn');
    } else if (result.kind === 'refused') {
      store.toast(result.message, 'warn');
    }
  };
  const b = (label: string, run: () => void, pri = false) => <span class="needs" title={ro ?? undefined}><button type="button" class={`btn sm${pri ? ' pri' : ''}`} disabled={!!ro} title={ro ?? undefined} onClick={run}>{label}</button></span>;
  if (d.status === 'pending') return null;
  if (d.status === 'failed') return <span class="racts">{b('Retry', redraft, true)}{b('Discard', discard)}</span>;
  if (d.status === 'none') return <span class="racts">{b('Discard', discard)}</span>;
  if (isDraftStale(q)) return <span class="racts">{b('Draft Again', redraft, true)}{b('Discard', discard)}</span>;
  // one action takes a ready draft (decisions: "a ready draft has one action"); to change it, use it and type.
  // Over text in the box it asks first, on the same button, as Draft all does: a second press replaces, leaving it does not
  const replaces = draftReplacesResponse(q, typed);
  const take = !replaces ? b('Use as Response', () => void use(null), true)
    : ask ? <span class="needs"><button type="button" class="btn sm pri" id="q-use-confirm" disabled={!!ro}
      ref={(el) => { if (el && !el.dataset.f) { el.dataset.f = '1'; el.focus({ preventScroll: true }); } }}
      onBlur={() => setAsk(null)} onKeyDown={(e) => { if (e.key === 'Escape')
      { e.preventDefault(); e.stopPropagation(); setAsk(null); } }}
      onClick={() => void use(ask)}>Replace Your Text · Confirm</button></span>
    : b('Use as Response', () => setAsk({ typed, over, rev: q.rev }), true);
  return <span class="racts">{take}{b('Discard', discard)}</span>;
}

/**
 * While the header row slides back, how much more it will take: the list is sized for where the header will be, not where it is
 * mid-slide, or the page overflows until the header has stopped and scrolls under the wheel meanwhile. 0 once it is back.
 */
function headerComing() {
  const page = document.querySelector<HTMLElement>('.home.qapage'); if (!page || page.classList.contains('tuck')) return 0;
  const head = page.querySelector<HTMLElement>('.headrow'), trail = page.querySelector<HTMLElement>('.trail');
  if (!head || !(head.getAnimations().length || trail?.getAnimations().length)) return 0;
  const now = head.offsetHeight - 1 + (trail ? parseFloat(getComputedStyle(trail).marginBottom) : 0);   // as `amount` in tuckOn
  return Math.max(0, qaHeaderSpace() - now);
}

/**
 * The height the Q&A table can have before the page scrolls: from its top to the bottom of the view, less the padding
 * of what holds it (the table is the last thing on the page). Worked out from positions, so nothing is laid out again:
 * with 2,000 questions, letting the table grow to measure it took up to 290ms a keystroke.
 */
function listRoom(l: HTMLElement, v: HTMLElement) {
  let pad = headerComing();
  for (let e = l.parentElement; e && e !== v; e = e.parentElement) { const cs = getComputedStyle(e); pad += parseFloat(cs.paddingBottom) + parseFloat(cs.borderBottomWidth); }
  const vr = v.getBoundingClientRect();
  return vr.top + v.clientTop + v.clientHeight - parseFloat(getComputedStyle(v).paddingBottom) - pad - (l.getBoundingClientRect().top + v.scrollTop);   // where the table starts with the page at its top
}

/** The Q&A header's buttons sit at the right of its top line, over the details' lines, which run under them once past the
 *  top line. The details make room for them there with a float as wide as they are (`--qnav`, .qlead::before in ui.css). */
function useNavRoom(key: string) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const n = ref.current, h = n?.parentElement; if (!n || !h) return;
    // a change after the panel was sized (the position, 9 of 9 to 10 of 10) may move the details' lines: the panel is sized again
    const set = (again = false) => { const w = Math.ceil(n.getBoundingClientRect().width) + 'px'; if (h.style.getPropertyValue('--qnav') === w) return; h.style.setProperty('--qnav', w); if (again) dispatchEvent(new Event('qa:fit')); };
    set(); if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => set(true)); ro.observe(n); return () => ro.disconnect();
  }, [key]);
  return ref;
}

/**
 * Sizes the panel: as tall as it needs, up to about 64% of the window (300 to 680px), then trimmed so the response
 * (and so the question beside it) ends on a whole line, never through one. The table below then gets the height that
 * is left. Runs again when the window or what the panel shows changes.
 */
function usePanelFit<T extends HTMLElement>(key: string) {
  const ref = useRef<T>(null);
  const list = () => document.querySelector<HTMLElement>('.md .list');
  useLayoutEffect(() => () => { const l = list(); if (l) l.style.maxHeight = ''; }, []);   // closed, the list has its own height again
  useLayoutEffect(() => {
    const fit = () => {
      const p = ref.current; if (!p) return;
      // "Not saved" under a box comes and goes without the panel being sized again: the height is worked out without it,
      // so the panel keeps its height through a save and the box has a part line only while the note shows
      p.classList.add('fitting'); try { size(p); } finally { p.classList.remove('fitting'); }
      fitList();
    };
    // The table below takes the height left in the window, so with a question open the page itself does not scroll: the wheel
    // scrolls the list and the page's headings stay in view. It keeps about two rows however short the window; then the page scrolls.
    const fitList = () => {
      const l = list(), v = document.getElementById('view'); if (!l || !v) return;
      const room = listRoom(l, v), natural = l.scrollHeight + l.offsetHeight - l.clientHeight;
      const want = natural <= room ? '' : Math.max(140, Math.floor(room)) + 'px';
      if (l.style.maxHeight !== want) l.style.maxHeight = want;   // written only when it changes: a write lays out every row again
    };
    const size = (p: T) => {
      // as tall as what it shows needs, up to about 64% of the window; the table scrolls below it
      const most = Math.round(Math.min(680, Math.max(300, innerHeight * 0.64)));
      // Worked out at the height the panel has, as if it were `most`, and written once at the end, and only when it
      // changes: each height written lays the table below out again, every row of it. A box's room
      // goes up and down with the panel's height, one for one.
      // a draft under the response box: each has a set height of its own (ui.css), and the panel is as tall as both
      // need, up to `most`. Measured with the panel's own height let go for a moment, and written only when it changes
      if (p.querySelector('.qstack.stacked')) {
        const had = p.style.height; p.style.height = '';
        const want = Math.min(most, Math.ceil(p.getBoundingClientRect().height)) + 'px';
        p.style.height = had; if (had !== want) p.style.height = want;
        const qs = p.querySelector<HTMLElement>('.qleft .qtext'); if (qs) qs.style.maxHeight = '';
        return;
      }
      const first = !p.style.height; if (first) p.style.height = most + 'px';
      const base = first ? most : p.getBoundingClientRect().height;
      let h = most; const done = () => { if (first || Math.abs(h - base) >= 1) p.style.height = h + 'px'; };   // within a pixel is the same: the boxes measure in whole pixels
      const qt = p.querySelector<HTMLElement>('.qleft .qtext'); if (qt) qt.style.maxHeight = '';
      const box = p.querySelector<HTMLElement>('.qright .rtext, .qright .rbox'); if (!box) { done(); return; }
      const inner = (el: HTMLElement) => { const cs = getComputedStyle(el); const padT = parseFloat(cs.paddingTop), padB = parseFloat(cs.paddingBottom); return { lh: parseFloat(cs.lineHeight) || 24, padT, padB, room: el.clientHeight - padT - padB, need: el.scrollHeight - padT - padB }; };
      const r = inner(box); const lh = r.lh; r.room += most - base;
      // Less, when that height would leave the table under its smallest (140px, as fitList) with the page scrolling, as a
      // long question did at 1024×640. It keeps four lines to write in, however short the window.
      const l = list(), v = document.getElementById('view');
      if (l && v && r.room > 0) {
        const over = Math.min(140, l.scrollHeight + l.offsetHeight - l.clientHeight) - (listRoom(l, v) - (most - base));
        if (over > 0) { h = Math.min(most, Math.max(most - over, most - r.room + 4 * lh)); r.room += h - most; }
      }
      if (r.room <= 0) { done(); return; }
      // how tall a field's text is, not the box it fills: measured with the field collapsed for a moment
      const natural = (el: HTMLElement) => { const cs = getComputedStyle(el); el.style.setProperty('flex', 'none', 'important'); el.style.setProperty('height', '0px', 'important'); const h = el.scrollHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom); el.style.removeProperty('flex'); el.style.removeProperty('height'); return h; };
      let ends: number[] = [];
      if (box.classList.contains('rbox')) { const top = box.getBoundingClientRect().top + r.padT - box.scrollTop; const rg = document.createRange(); ends = [...box.querySelectorAll('p, .dtext')].flatMap((x) => { rg.selectNodeContents(x); return [...rg.getClientRects()].map((c) => c.bottom - top); }); }
      const respNeed = box.classList.contains('rbox') ? (ends.length ? Math.max(...ends) : 2 * lh) : natural(box);
      const qNeed = qt ? natural(qt) : 0;
      // at least four lines to write in; no more than the room there is
      let target = Math.min(r.room, Math.max(4 * lh, respNeed, qNeed));
      target = Math.floor(target / lh + 0.02) * lh;                      // whole lines of the response's type
      if (ends.length && ends.some((e) => e > target + 0.5)) { const fits = ends.filter((e) => e <= target + 0.5); if (fits.length) target = Math.max(...fits); }   // a long draft ends on its last whole line
      const trim = r.room - target; if (trim > 0.5) h -= trim;
      done();
      // the question, beside it, shows whole lines of its own and scrolls for the rest
      if (qt) { const q = inner(qt); qt.style.maxHeight = (Math.floor(q.room / q.lh + 0.1) * q.lh + q.padT + q.padB + qt.offsetHeight - qt.clientHeight) + 'px'; }
    };
    fit(); addEventListener('resize', fit); addEventListener('qa:fit', fit); return () => { removeEventListener('resize', fit); removeEventListener('qa:fit', fit); };   // qa:fit: the header row tucked away or came back
  });
  return ref;
}

function DraftAllButton({ dealId, eligible }: { dealId: string; eligible: number }) {
  const store = useStore(); const s = useAppState(); const ro = useContext(ReadOnlyContext);
  const b = s.ui.batch;
  // every state in the same wrapper, so the button stays the same element and keeps the focus as its state changes
  // each state has a short label for a narrow window, so the controls stay on one row at 1024px with four-digit counts;
  // its name for a screen reader is the full sentence whatever the window
  if (b && b.dealId === dealId) return <span class="needs"><button class="btn sm pri" type="button" id="qa-draftall" aria-label={`Drafting ${b.done} of ${b.total}, ${b.stopping ? 'stopping' : 'stop'}`} onClick={() => stopDraftAll(store, dealId)}><span class="long">Drafting {b.done} of {b.total} · {b.stopping ? 'Stopping' : 'Stop'}</span><span class="short">{b.stopping ? 'Stopping' : `${b.done}/${b.total} · Stop`}</span></button></span>;
  if (s.ui.confirmDraftAll) return <span class="needs"><button class="btn sm pri" type="button" id="qa-draftall" aria-label={`Draft ${eligible} question${eligible === 1 ? '' : 's'}, confirm`} onBlur={() => store.ui({ confirmDraftAll: false })} onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); store.ui({ confirmDraftAll: false }); } }} onClick={() => { store.ui({ confirmDraftAll: false }); void draftAll(store, dealId, typedResponse); }}><span class="long">Draft {eligible} question{eligible === 1 ? '' : 's'} · confirm</span><span class="short">Draft {eligible} · confirm</span></button></span>;
  // off, it says why: on hover (the wrapper takes the pointer from the disabled button) and to a screen reader, as Create does in the new-deal dialog
  const why = ro ?? (!eligible ? 'Nothing left to draft' : null);
  return <span class="needs" title={why ?? undefined}><button class="btn sm pri" type="button" id="qa-draftall"
    disabled={!!why} aria-description={why ?? undefined} onClick={() => store.ui({ confirmDraftAll: true })}><span
    class="long">Draft All Open</span><span class="short">Draft All</span></button></span>;
}

/** A hidden row holding each column's widest value, so a long list drawn a part at a time keeps its column widths. */
function Sizer({ list, wide, hide }: { list: Question[]; wide: boolean; hide: Record<string, boolean> }) {
  const widest = (f: (r: Question) => string) => list.reduce((w, r) => { const v = f(r) ?? ''; return v.length > w.length ? v : w; }, '');
  return (
    <div class="li vsize" aria-hidden="true">
      <span class="n">{widest((r) => String(r.n))}</span>{!hide.priority && <span class="pr">{widest((r) => r.priority)}</span>}{!hide.askedBy && <span class="by">{widest((r) => r.askedBy)}</span>}<span class="q" />{wide && !hide.response && <span class="rs" />}{wide && !hide.respondedBy && <span class="rby">{widest((r) => r.respondedBy)}</span>}{wide && !hide.responded && <span class="rdt">{widest((r) => fmtDate(r.responded))}</span>}{wide && !hide.status && <span class="stc">{widest((r) => STATUS_LABEL[r.status])}</span>}
    </div>
  );
}

