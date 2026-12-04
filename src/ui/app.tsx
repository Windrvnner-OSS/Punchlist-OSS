import { createContext } from 'preact';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { dealRows, dismissInterrupted, interruptedView, railDealGroups } from '../app/dealView';
import { showReopenedQaImport } from '../app/qaImport';
import { windowCatalog, type WindowCatalog } from '../app/windowCatalog';
import { commandLabel, commandPlace } from '../app/commandLabels';
import {
  replaceNoticeDealNames, noticeActions, shownNotices,
} from '../app/undoNotice';
import { StoreContext, useAppState, useStore, lastInput, nameDir } from './hooks';
import { Icon } from './icons';
import { Notice, NoticeWords } from './notice';
import type { Store } from '../app/store';
import type { State } from '../app/state';
import { QaPage, UndoImportDialog } from './qa';
import { DealPage } from './deal';
import { OverviewPage } from './overview';
import { ChecklistPage } from './checklist';
import { ConversationPage, Composer } from './conversation';
import { QueueStrip } from './queueStrip';
import { scopeOfRoute, scopeValid } from '../app/conversations';
import { AskFirst, NewDealDialog, DeleteDealDialog } from './dialogs';
import { AddDealDialog, DealMore, RemoveDealDialog } from './addDeal';
import { ExportQaDialog, ExportFindingsDialog } from './transfer';
import { ImportDialog } from './qaImport';
import { IssuesListDialog } from './issuesList';
import { CloseSettledDialog } from './closeSettled';
import { AddUnresolvedDialog } from './addUnresolved';
import { DeletedDialog } from './deleted';
import { ResolveDialog } from './resolve';
import { SettingsDialog } from './settings';
import { FirmChecklistDialog } from './firmChecklist';
import { LocateDialog } from './relink';
import { PlaceKeptDialog } from './placeKept';
import { SearchBox } from './search';
import { TwinLabel } from './dealLabel';
import { homeExamples } from '../app/homeExamples';
import { AccountRow } from './connection';
import { ReadOnlyContext, SignedOutContext } from './editField';
import { SERVICE } from '../control';
import { takeNavPatch, takeFocusAfter, followHash } from './nav';
import { isReading, dealUiOnRouteChange, routeFromHash, dealHash, dealTwinLabels } from '../app/state';
import { initialDealFromHash } from '../app/dealUi';
import { num } from './counts';
import { bindTipTime } from './tip';
import { useShellKeys } from './shellKeys';
import { openNewDeal } from '../app/dealFolders';
import { BootFailed } from './bootFailed';

const CatalogContext = createContext<WindowCatalog | null>(null);

export function App({ store, catalog = windowCatalog(store) }: { store: Store; catalog?: WindowCatalog }) {
  useLayoutEffect(() => bindTipTime(store), [store]);
  return <StoreContext.Provider value={store}>
    <CatalogContext.Provider value={catalog}><Shell /></CatalogContext.Provider>
  </StoreContext.Provider>;
}

function Shell() {
  const store = useStore();
  const s = useAppState();
  const catalog = useContext(CatalogContext) ?? windowCatalog(store);
  useShellRoute(store);
  useWindowAppearance(s);
  useShellKeys(store, catalog);
  const ro = s.signin?.out ? store.readOnly() : null;
  return (
    <SignedOutContext.Provider value={ro}><ReadOnlyContext.Provider value={ro}>
      <ShellStage state={s} catalog={catalog} />
      <Notices catalog={catalog} />
      <ShellDialogs state={s} />
    </ReadOnlyContext.Provider></SignedOutContext.Provider>
  );
}

function ShellStage({ state: s, catalog }: { state: State; catalog: WindowCatalog }) {
  const ready = s.boot.stage === 'ready';
  const route = s.ui.route;
  const scope = scopeOfRoute(route);
  return (
      <div id="app">
        <a class="skip" id="skip" href="#view" onClick={(event) => {
          event.preventDefault();
          document.getElementById('view')?.focus();
        }}>Skip to the page</a>
        <Rail />
        <section class="stage">
          <main class={`view homeview ${route.name !== 'home' ? 'top' : ''} ${scope ? 'chatview' : ''}`}
            id="view" tabIndex={-1}>
            <ShellPage state={s} catalog={catalog} />
          </main>
          {ready && scope && scopeValid(s, scope) === true && <Composer scope={scope} />}
        </section>
      </div>
  );
}

function ShellPage({ state, catalog }: { state: State; catalog: WindowCatalog }) {
  if (state.boot.stage !== 'ready') {
    return state.boot.error ? <BootFailed message={state.boot.error} retry={() => { void catalog.dispatch({ name: 'RetryWindowBoot', input: {} }); }} />
      : <BootShell />;
  }
  const route = state.ui.route;
  if (route.name === 'home') return <Home />;
  const scope = scopeOfRoute(route);
  if (scope) return <ConversationPage scope={scope} />;
  const deal = 'dealId' in route && route.dealId ? state.deals[route.dealId] : null;
  if (!deal) return <NotFound />;
  // A deal key keeps in-progress edits with their own page.
  if (route.name === 'qa') return <QaPage key={deal.id} dealId={deal.id} />;
  if (route.name === 'overview') return <OverviewPage key={deal.id} dealId={deal.id} />;
  if (route.name === 'checklist') return <ChecklistPage key={deal.id} dealId={deal.id} />;
  return <DealPage key={deal.id} dealId={deal.id} />;
}

function ShellDialogs({ state: s }: { state: State }) {
  return (
    <>
      {s.ui.addDeal && <AddDealDialog />}
      {s.ui.removeDeal && <RemoveDealDialog dealId={s.ui.removeDeal} />}
      {s.ui.newDeal && <NewDealDialog />}
      {s.ui.deleteDeal && s.deals[s.ui.deleteDeal.dealId] && <DeleteDealDialog />}
      {s.ui.dialog && s.deals[s.ui.dialog.dealId] && <DealDialog dialog={s.ui.dialog} />}
      {s.ui.settings && <SettingsDialog />}
      {s.ui.firmChecklist && <FirmChecklistDialog />}
      {s.ui.locate && <LocateDialog />}
    </>
  );
}

function DealDialog({ dialog }: { dialog: NonNullable<State['ui']['dialog']> }) {
  const { dealId } = dialog;
  switch (dialog.kind) {
    case 'importQa': return <ImportDialog dealId={dealId} />;
    case 'exportQa': return <ExportQaDialog dealId={dealId} />;
    case 'deleted': return <DeletedDialog dealId={dealId} />;
    case 'importIssues': return <IssuesListDialog dealId={dealId} />;
    case 'placeKept': return <PlaceKeptDialog dealId={dealId} />;
    case 'closeSettled': return <CloseSettledDialog dealId={dealId} />;
    case 'undoImport': return <UndoImportDialog dealId={dealId} />;
    case 'addUnresolved': return <AddUnresolvedDialog dealId={dealId} />;
    case 'resolveQa': return <ResolveDialog key="rsv" dealId={dealId} questionId={dialog.questionId} />;
    default: return <ExportFindingsDialog dealId={dealId} />;
  }
}

function useShellRoute(store: Store) {
  useEffect(() => {
    const apply = () => {
      const route = routeFromHash(location.hash);
      const was = store.get().ui.route;
      const navigation = dealUiOnRouteChange(was, route, takeNavPatch());
      store.ui({ route, doc: null, docAside: null, side: null, queueSearch: '', dialog: null,
        searchFocus: null, ...navigation });
      // Return focus to the opener, or to the page when the opener is gone.
      const backTo = takeFocusAfter();
      requestAnimationFrame(() => {
        const back = firstFocusTarget(backTo);
        if (back) back.focus();
        else if (!document.activeElement || document.activeElement === document.body) {
          document.getElementById('view')?.focus({ preventScroll: true });
        }
      });
    };
    return followHash(store, apply);
  }, []);
}

function firstFocusTarget(selectors: string[]): HTMLElement | null {
  const [selector, ...remaining] = selectors;
  if (!selector) return null;
  return document.querySelector<HTMLElement>(selector) ?? firstFocusTarget(remaining);
}

function useWindowAppearance(s: State) {
  useLayoutEffect(() => {
    document.title = windowTitle(s);
    document.body.classList.toggle('booting', s.boot.stage !== 'ready');
    document.body.classList.toggle('offline', s.net.down);
  }, [s.ui.route, s.deals, s.findings, s.questions, s.boot.stage, s.net.down]);
}

function windowTitle(state: State) {
  const route = state.ui.route;
  const deal = 'dealId' in route && route.dealId ? state.deals[route.dealId] : null;
  if (!deal) return route.name === 'chat' ? 'Ask — Punchlist' : 'Punchlist';
  return `${windowTitleDetail(state)}${deal.name} — Punchlist`;
}

function windowTitleDetail(state: State) {
  const route = state.ui.route;
  if (route.name === 'qa') return 'Q&A · ';
  if (route.name === 'finding') {
    const finding = state.findings[route.findingId];
    return finding ? `${finding.title} · ` : '';
  }
  if (route.name === 'question') {
    const question = state.questions[route.questionId];
    return question ? `Q${question.n} · ` : '';
  }
  return '';
}

function SignInBar() {
  const store = useStore();
  const catalog = useContext(CatalogContext) ?? windowCatalog(store);
  const [hidden, setHidden] = useState(false);   // until it shows again: the account row still says Read-only
  if (hidden) return null;
  const signIn = async () => { await catalog.dispatch({ name: 'SignInFromNotice', input: {} }); };
  return (
    <Notice class="robar" id="signin-bar" role="alert" glyph="warn" onClose={() => setHidden(true)}
      actions={[{ label: 'Sign In', run: signIn, id: 'signin-bar-go' }]}>
      <NoticeWords text={`Read-only · Not signed in to ${SERVICE}`} />
    </Notice>
  );
}

function BootShell() {
  return <div class="home"><div class="center"><h1 class="ttl">What would you like to know?</h1><form
    class="askbox glass" id="homeask" aria-hidden="true"><div class="chips" /><textarea rows={1} disabled
    aria-label="Ask" /><div class="bar" /></form></div></div>;
}


function NotFound() {
  return (
    <div class="home firstrun">
      <div class="center">
        <h1 class="ttl">That deal isn’t here</h1>
        <p class="fr-line">
          It may have been deleted. <a class="linkb" href="#deals">Back to Home</a>
        </p>
      </div>
    </div>
  );
}

function Rail() {
  const store = useStore(); const s = useAppState(); const ro = useContext(ReadOnlyContext);
  // which groups are unfolded is one of the person's view choices: it is kept with the others, so a reload does not unfold them
  const open = s.prefs.railOpen;
  const setOpen = (group: string, expanded: boolean) =>
    store.setPrefs(({ railOpen }) => ({ railOpen: { ...railOpen, [group]: expanded } }));
  const r = s.ui.route; const cur = 'dealId' in r && r.dealId ? r.dealId : null;
  const groups = railDealGroups(s);
  // the group holding the deal on screen opens when you arrive there or it moves group; after that it folds like any other
  const curGroup = cur ? s.deals[cur]?.group : undefined;
  // The exception is the deal the app was opened on: if its group was folded by hand, a reload leaves it folded.
  // (The deal is read from the address the app was opened at, because the route is not applied until after the first render. It counts once.)
  const startedOn = useRef(initialDealFromHash(location.hash));
  useLayoutEffect(() => {
    if (!curGroup) return;
    const reopened = cur === startedOn.current; startedOn.current = null;
    const o = store.get().prefs.railOpen;
    if (o[curGroup] || (reopened && o[curGroup] === false)) return;
    setOpen(curGroup, true);
  }, [cur, curGroup]);
  const scope = scopeOfRoute(r);
  const queued = scope && (scope.kind === 'finding' || scope.kind === 'question') && scopeValid(s, scope) === true ? scope : null;
  const booting = s.boot.stage !== 'ready';
  return (
    <aside class="rail glass pane">
      <div class="brand"><span class="mark" id="brand-mark" aria-hidden="true"><Icon name="mark" size={16} /></span><button type="button" id="new-deal" class="plus" title={ro ?? 'Add deal'} aria-label="Add deal" disabled={!!ro} onClick={() => store.ui({ addDeal: true })}><Icon name="plus" size={16} /></button></div>
      {queued || isReading(s.ui) ? (s.ui.palette && <SearchBox float />) : <SearchBox />}
      {(queued || isReading(s.ui)) && <div class="rtools">
        <button type="button" class="railx" id="rt-search" aria-label="Search" title="Search (Ctrl K)" onMouseDown={(e) => e.preventDefault()} onClick={() => store.ui({ palette: !store.get().ui.palette })}><Icon name="search" size={15} sw={2} /></button>
        <button type="button" class="railx" id="rt-settings" aria-label="Settings" title="Settings" aria-haspopup="dialog" onClick={() => store.ui({ settings: true })}><Icon name="gear" size={15} /></button>
      </div>}
      <nav id="rail-nav" aria-label="Primary">
        {booting ? <div class="ph" aria-hidden="true"><i /><i /><i /><i /><i /></div>
          : queued ? <QueueStrip scope={queued} />
          : isReading(s.ui) ? <a href="#deals" class="railx" title="Home" aria-label="Home">
            <Icon name="home" size={16} />
          </a> : <>
        <a href="#deals" class={r.name === 'home' ? 'on' : ''} aria-current={r.name === 'home' ? 'page' : undefined}>Home</a>
        {/* a group shows once it has a deal */}
        {groups.map(({ group, label, deals }) => (
          <RailGroup key={group} label={label} deals={deals}
            open={!!open[group]} toggle={() => setOpen(group, !open[group])} cur={cur} />))}
        </>}
      </nav>
      <AccountRow />
    </aside>
  );
}

/**
 * A group of deals in the sidebar, folding under its heading. It lists deals only: a deal's pages are its tabs
 *. A group with no deal is not shown.
 */
function RailGroup({ label, deals, open, toggle, cur }: {
  label: string; deals: State['deals'][string][]; open: boolean; toggle: () => void; cur: string | null;
}) {
  const s = useAppState();
  const twinOf = useMemo(() => dealTwinLabels(Object.values(s.deals)), [s.deals]);
  if (!deals.length) return null;
  const row = (d: State['deals'][string]) => {
    const twin = twinOf(d);
    const label = twin ? `${d.name} · ${twin}` : d.name;
    return (
      <div class="drow" key={d.id}>
        <a href={`#${dealHash(s.prefs, d.id)}`} class={`dealrow ${cur === d.id ? 'on' : ''}`}
          aria-current={cur === d.id ? 'true' : undefined} title={label} aria-label={twin ? label : undefined}>
          <span class="dn1" dir={nameDir(d.name)}>{d.name}</span>
          {twin && <span class="dtw"><TwinLabel text={twinOf(d, true)} focus={twinOf(d, 'focus')} /></span>}
        </a>
        <DealMore dealId={d.id} />
      </div>
    );
  };
  return (
    <div>
      <button type="button" class="grp-h" aria-expanded={open} onClick={toggle}>
        <span class={`tri ${open ? 'open' : ''}`}><Icon name="chevr" size={12} /></span>
        {label}<span class="cnt">{num(deals.length)}</span>
      </button>
      {open && deals.map(row)}
    </div>
  );
}

function Home() {
  const store = useStore(); const s = useAppState(); const ro = useContext(ReadOnlyContext);
  const deals = dealRows(s, 'home');
  if (!deals.length) return (
    <div class="home firstrun"><div class="center">
      <h1 class="ttl">Start with a deal</h1>
      {/* no line of explanation on screen: it is the button's tooltip instead */}
      {/* with deals in the shared folder already, the way in is Add deal, which also offers New deal */}
      {Object.keys(s.deals).length ? <button type="button" class="btn pri fr-new" id="fr-new"
        title={ro ?? 'Add a deal the team already has, or start a new one'} disabled={!!ro}
        onClick={() => store.ui({ addDeal: true })}><Icon name="plus" size={15} /> Add Deal</button>
        : <button type="button" class="btn pri fr-new" id="fr-new"
          title={ro ??
          'Name the deal and point it at the data-room folders. Indexing and the first pass start on their own.'}
          disabled={!!ro} onClick={() => openNewDeal(store)}><Icon
          name="plus" size={15} /> New Deal</button>}
    </div></div>
  );
  return (
    <div class="home"><div class="center">
      <h1 class="ttl">What would you like to know?</h1>
      {/* the heading and the box at the window's center, with example questions in the box */}
      <Composer scope={{ kind: 'all' }} launch="home" examples={homeExamples(deals.map(({ deal }) => deal.name))} />
      {/* Home is the composer alone: the deals are in the sidebar, records in two versions on their own deal */}
    </div></div>
  );
}

/** A long deal name shortened in the middle, so the words after it ("moved to Monitoring") still show. */
export function middleName(name: string): string {
  const w = name.split(' ');
  if (name.length <= 32 || w.length < 5) return name;
  return `${w.slice(0, 2).join(' ')}…${w.slice(-2).join(' ')}`;
}

/**
 * Notices sit in one stack at the top of the page column (right of the sidebar), clear of the composer and the
 * reading bar at the bottom. Up to three toasts stack as a deck: the newest in front and the
 * older ones peeking behind it; pointing at the deck or tabbing into it spreads them, so each keeps its Undo.
 */
export function Notices({ catalog: supplied }: { catalog?: WindowCatalog } = {}) {
  const store = useStore();
  const s = useAppState();
  const catalog = supplied ?? windowCatalog(store);
  const shown = shownNotices(s.ui);
  const newest = shown[shown.length - 1];
  // The clock stops while the pointer or the keyboard focus is on a toast. The two are tracked apart (leaving with
  // one must not restart the clock while the other is still there) and re-read from the page whenever the set of
  // toasts changes, because a toast that vanishes under the pointer or with the focus on it sends no leave event.
  const box = useRef<HTMLDivElement>(null);
  const sync = () => { const el = box.current; if (el && (el.matches(':hover') || el.contains(document.activeElement))) store.holdToasts(); else store.releaseToasts(); };
  useLayoutEffect(sync, [shown.map((t) => t.id).join()]);
  // the page column, measured from #view as it lays out (the sidebar folds and widens, so CSS alone can't know it)
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const v = document.getElementById('view'); const n = root.current; if (!v || !n) return;
    const place = () => { const r = v.getBoundingClientRect(); n.style.setProperty('--colmid', `${r.left + r.width / 2}px`); n.style.setProperty('--colw', `${r.width}px`); };
    // how far down the notices reach, so an open dialog starts below them instead of under them
    const reach = () => { const r = n.getBoundingClientRect(); document.documentElement.style.setProperty('--notices-h', r.height ? `${Math.ceil(r.bottom)}px` : '0px'); };
    place(); reach(); const ro = new ResizeObserver(place); ro.observe(v); const rn = new ResizeObserver(reach); rn.observe(n); return () => { ro.disconnect(); rn.disconnect(); };
  }, []);
  const { run, dismiss } = noticeActions(store, catalog);
  return (
    <div class="notices" ref={root}>
      {s.net.down && <NetBar catalog={catalog} />}
      {s.signin?.out && <SignInBar />}
      <InterruptedBar catalog={catalog} />
      <div class="toasts" role="status" ref={box} onMouseEnter={sync} onMouseLeave={sync} onFocusIn={sync} onFocusOut={() => requestAnimationFrame(sync)}>
        {shown.map((t) => {
          const words = t.cut ? t.text : replaceNoticeDealNames(s, t, middleName);
          return (
            <Notice key={t.id} id={t === newest ? 'toast' : undefined} glyph={t.glyph}
              tip={t.more ?? (t.cut || words !== t.text ? t.text : undefined)} full={t.text}
              actions={t.action ? [{ label: t.action.label, run: () => void run(t) }] : []}
              onClose={() => void dismiss(t)}>
              {/* the whole text on hover when it is shortened: a long deal name, or a line that doesn't fit */}
              <NoticeWords text={words} cut={t.cut} />
            </Notice>);
        })}
      </div>
    </div>
  );
}

function NetBar({ catalog }: { catalog: WindowCatalog }) {
  const [hidden, setHidden] = useState(false);
  if (hidden) return null;
  return (
    <Notice class="netbar" role="alert" glyph="warn" onClose={() => setHidden(true)}
      actions={[{ label: 'Retry Now', run: () => void catalog.dispatch({ name: 'ProbeWindow', input: {} }) }]}>
      <NoticeWords text="Not connected · Retrying" />
    </Notice>
  );
}

/** Hidden and overflowed actions stay counted, and Show starts the next group with the first hidden action (#565). */
function InterruptedBar({ catalog }: { catalog: WindowCatalog }) {
  const s = useAppState();
  const [first, setFirst] = useState<string>();
  const [dismissed, setDismissed] = useState<string[]>([]);
  const bar = useRef<HTMLDivElement>(null);
  const { showing, hidden, covered } = interruptedView(s, first, dismissed);
  const show = () => {
    setFirst(hidden[0].id);
    setDismissed([]);
    requestAnimationFrame(() => bar.current?.querySelector<HTMLElement>('.intop .tundo')?.focus());
  };
  const hide = (id: string) => {
    setDismissed((current) => dismissInterrupted(s, current, id));
  };
  if (!showing.length && !hidden.length) return null;
  return (
    <div class="intbar" role="status" ref={bar}>
      {showing.map((op) => (
        <Interrupted catalog={catalog} key={op.id} id={op.id} what={commandLabel(op.command, op.input)}
          where={commandPlace(s, op.input)}
          covered={covered.includes(op.id)} onHide={() => hide(op.id)} />))}
      {hidden.length > 0 && (
        <Notice glyph="warn" actions={[{ label: 'Show', run: show }]}>
          <NoticeWords text={`${hidden.length} more interrupted`} />
        </Notice>)}
    </div>
  );
}

function Interrupted({ catalog, id, what, where, covered, onHide }: {
  catalog: WindowCatalog;
  id: string; what: string; where: string; covered: boolean; onHide: () => void;
}) {
  const store = useStore();
  // Discard drops what was typed into the action, so it asks first in the app's confirm (#1055)
  const [receipt, setReceipt] = useState<string>();
  const previewing = useRef(false);
  const place = where ? ` · ${where}` : '';
  const named = `${what}${place}`;
  const text = `${what} interrupted${place}`;
  const retry = async () => {
    const result = await catalog.dispatch({ name: 'Retry', input: { opId: id } });
    if (result.ok && result.value.kind === 'qaImportReopened') showReopenedQaImport(store, result.value);
    else if (!result.ok) store.toast(result.error.message, 'warn');
  };
  const askDiscard = async () => {
    // #1739: Keep one receipt from preview through the dialog's answer.
    if (previewing.current) return;
    previewing.current = true;
    const result = await catalog.dispatch({ name: 'DiscardOperation', input: { opId: id } });
    if (result.ok && result.value.kind === 'confirmation') {
      setReceipt(result.value.receipt);
      return;
    }
    previewing.current = false;
    if (!result.ok) store.toast(`Couldn’t discard · ${result.error.message}`, 'warn');
  };
  const answerDiscard = async (kind: 'approve' | 'cancel') => {
    if (!receipt) return;
    setReceipt(undefined);
    const result = await catalog.confirm(receipt, { kind });
    previewing.current = false;
    if (!result.ok) store.toast(`Couldn’t discard · ${result.error.message}`, 'warn');
  };
  return (
    <>
      <Notice id={`interrupted-${id}`} class={covered ? 'intop intop-covered' : 'intop'}
        glyph="warn" full={text} onClose={onHide}
        actions={[
          { label: 'Retry', run: () => void retry() },
          { label: 'Discard', run: () => void askDiscard() },
        ]}>
        <NoticeWords text={text} />
      </Notice>
      {receipt && <AskFirst ask="Discard this interrupted action?" text={named} go="Discard"
        onKeep={() => void answerDiscard('cancel')} onGo={() => void answerDiscard('approve')} />}
    </>
  );
}
