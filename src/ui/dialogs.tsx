import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useAppState, useStore } from './hooks';
import { Icon } from './icons';
import { dealLabel } from '../app/state';
import { typedDeleteNameMatches } from '../app/dealDeleteName';
import { confirmDeleteDeal } from '../app/dealSetup';
import { windowCatalog } from '../app/windowCatalog';

/**
 * The one modal primitive. Only one is open at a time: while it is, the app behind is inert,
 * Tab cycles inside it, Escape closes it, and closing returns focus to whatever opened it.
 */
export function Modal({ children, onClose, label, blur, className = '' }: { children: preact.ComponentChildren; onClose: () => void; label: string; blur?: boolean; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose); close.current = onClose;
  useLayoutEffect(() => {                                 // before paint: no moment where the dialog is up but the app behind still takes keys
    const opener = document.activeElement as HTMLElement | null;
    const app = document.getElementById('app'); if (app) app.inert = true;
    // first focus: what the dialog asks for (marked), else the first field, else the first button that is not Close
    const shown = (sel: string) => [...(ref.current?.querySelectorAll<HTMLElement>(sel) ?? [])].find((el) => !(el as HTMLButtonElement).disabled && el.getClientRects().length > 0);
    (shown('[data-autofocus]') ?? shown('input:not([type="hidden"]):not([type="file"]),select,textarea') ?? shown('button:not(.x)') ?? shown('button'))?.focus({ preventScroll: true });
    if (ref.current) ref.current.scrollTop = 0;         // a dialog opens at its top, wherever the focus starts
    const onKey = (e: KeyboardEvent) => {
      if (ref.current?.querySelector('[aria-haspopup][aria-expanded="true"]')) return;   // a menu opened from the dialog takes Escape and Tab itself
      if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close.current(); return; }
      if (e.key !== 'Tab' || !ref.current) return;
      const f = [...ref.current.querySelectorAll<HTMLElement>('button,[href],input,select,textarea,[tabindex]:not([tabindex="-1"])')].filter((el) => !(el as HTMLButtonElement).disabled && el.getClientRects().length);
      if (!f.length) return;
      const a = document.activeElement; const i = f.indexOf(a as HTMLElement);
      // from a part of the dialog that is not a stop itself (a list it opened on), Tab goes on to the next stop after it, Shift Tab to the one before
      if (i === -1 && a && ref.current.contains(a)) { const after = (el: HTMLElement) => !!(a.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING); e.preventDefault(); (e.shiftKey ? [...f].reverse().find((el) => !after(el)) ?? f[f.length - 1] : f.find(after) ?? f[0]).focus(); return; }
      if (e.shiftKey && (i <= 0)) { e.preventDefault(); f[f.length - 1].focus(); } else if (!e.shiftKey && (i === -1 || i === f.length - 1)) { e.preventDefault(); f[0].focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    // a sticky header or footer blurs what scrolls under it, and only then: over nothing, its blur would show as a band
    const d = ref.current; const under = () => { if (!d) return; d.classList.toggle('under-top', d.scrollTop > 0); d.classList.toggle('under-foot', d.scrollTop + d.clientHeight < d.scrollHeight - 1); };
    const ro = new ResizeObserver(under); const watch = () => { if (d) for (const c of d.children) ro.observe(c); };   // parts shown later too
    const mo = new MutationObserver(() => { watch(); under(); }); if (d) { ro.observe(d); watch(); mo.observe(d, { childList: true }); d.addEventListener('scroll', under, { passive: true }); } under();
    return () => { ro.disconnect(); mo.disconnect(); d?.removeEventListener('scroll', under); document.removeEventListener('keydown', onKey, true); if (app) app.inert = false; if (opener && opener.isConnected) opener.focus(); };
  }, []);
  // a press on the backdrop never closes a dialog, so a stray click cannot lose what was typed
  return (
    <div class={`scrim ${blur ? 'blur' : ''}`}>
      <div class={`dlg ${className}`} role="dialog" aria-modal="true" aria-label={label} ref={ref}>{children}</div>
    </div>
  );
}

/**
 * The app's confirm, for a big action that asks first rather than leaning on the Undo after (few people
 * notice an Undo). The question is the title, with a line of what it changes when there is one; the safe choice takes
 * the focus and the one that acts is filled, as in Remove from my deals. It is put over the app, wherever it is asked from.
 */
export function AskFirst({ ask, text, keep = 'Keep It', go, why, onKeep, onGo }:
  { ask: string; text?: string; keep?: string; go: string; why?: string; onKeep: () => void; onGo: () => void }) {
  return createPortal(
    <Modal onClose={onKeep} label={ask} blur className={`sdlg dddlg${text ? '' : ' uldlg'}`}>
      <div class="shead"><h2 id="ask-title">{ask}</h2><button type="button" class="x" aria-label="Close" title="Close (Esc)" onClick={onKeep}><Icon name="close" size={15} /></button></div>
      {text && <p class="ddtext" id="ask-text">{text}</p>}
      <div class="xfoot"><span class="grow" /><button type="button" class="btn sm" id="ask-keep" data-autofocus onClick={onKeep}>{keep}</button><button type="button" class="btn sm pri" id="ask-go" title={why} onClick={onGo}>{go}</button></div>
    </Modal>, document.body);
}

/** A dialog's title, and the × that closes it (Escape does too) */
export function DialogHead({ title, onClose, disabled }: { title: string; onClose: () => void; disabled?: boolean }) {
  return (
    <div class="shead">
      <h2>{title}</h2>
      <button type="button" class="x" aria-label="Close" title="Close (Esc)" disabled={disabled} onClick={onClose}>
        <Icon name="close" size={15} />
      </button>
    </div>
  );
}

/** In place of an import dialog's buttons, once a file has been read: close it and lose what was chosen, or keep going.
 *  Like the app's other asks, the safe choice takes the focus and the one that commits is filled. */
export function LeaveFoot({ id, ask, keep, leave, go = 'Close' }: { id: string; ask: string; keep: () => void; leave: () => void; /** the leaving button's word */ go?: string }) {
  // Keep going hands the focus back to where it was when the ask came up, such as the column picker Escape was pressed in.
  // When that is gone (it was in the footer the ask replaced) or outside the dialog, the footer's main button takes it
  const first = useRef<HTMLButtonElement>(null); const was = useRef<Element | null>(null);
  useEffect(() => { was.current = document.activeElement; first.current?.focus(); }, []);
  const back = () => {
    const el = was.current; const dlg = first.current?.closest('.dlg'); keep();
    requestAnimationFrame(() => {
      // the ask may be back before this frame (a click outside or Escape straight after Keep going): its own Keep going hands the
      // focus back then, and moving it here would leave that later ask holding a stale place to return to
      if (document.getElementById(id)) return;
      if (el instanceof HTMLElement && el.isConnected && dlg?.contains(el)) { el.focus(); return; }
      (dlg?.querySelector<HTMLElement>('.xfoot .btn.pri:not(:disabled)') ?? dlg?.querySelector<HTMLElement>('input:not([type="hidden"]):not([type="file"]):not(:disabled),select:not(:disabled)'))?.focus();
    });
  };
  return <div class="xfoot" id={id}><span role="alert">{ask}</span><span class="grow" /><button class="btn sm"
    type="button" ref={first} onClick={back}>Keep Going</button><button class="btn sm pri" type="button"
    id={`${id}-go`} onClick={leave}>{go}</button></div>;
}

/**
 * Deleting a deal takes two pop-ups: the name is typed in the first, and the second asks once more. There is no Undo,
 * so the second one opens with the focus on the way out.
 */
export function DeleteDealDialog() {
  const store = useStore(); const s = useAppState();
  const dd = s.ui.deleteDeal; const d = dd ? s.deals[dd.dealId] : undefined;
  const catalog = windowCatalog(store);
  const close = () => {
    store.ui({ deleteDeal: null });
    if (dd?.receipt) void catalog.confirm(dd.receipt, { kind: 'cancel' });
  };
  if (!dd || !d) return null;
  const label = dealLabel(s, d);
  const named = !!dd.receipt && !dd.busy && typedDeleteNameMatches(dd.typed, d.name);
  const next = async () => {
    if (!named || !dd.receipt) return;
    await confirmDeleteDeal(store, dd.receipt, { kind: 'typeName', name: dd.typed });
  };
  const go = async () => {
    if (!dd.receipt || !(await confirmDeleteDeal(store, dd.receipt, { kind: 'approve' }))) return;
    store.toast(`${label} deleted`, 'done', undefined, false, undefined, label === d.name ? undefined : label);
    location.hash = 'deals';
  };
  if (dd.sure) return (
    <Modal key="sure" onClose={close} label={`Delete ${label} for good?`} blur className="sdlg dddlg">
      <div class="shead"><h2 id="dd-title">Delete {label} for good?</h2><button type="button" class="x"
        aria-label="Close" title="Close (Esc)" onClick={close}><Icon name="close" size={15} /></button></div>
      <p class="ddtext">Its findings and its Q&amp;A will be deleted. This cannot be undone.</p>
      {dd.error && <p class="emptyline err" id="dd-err" role="alert">{dd.error}</p>}
      <div class="xfoot"><span class="grow" /><button type="button" class="btn sm" id="dd-keep" data-autofocus
        onClick={close}>Keep the Deal</button><button type="button" class="btn sm pri" id="dd-go" disabled={dd.busy}
        onClick={() => void go()}>Delete for Good</button></div>
    </Modal>
  );
  return (
    <Modal key="name" onClose={close} label="Delete this deal?" blur className="sdlg dddlg">
      <div class="shead"><h2 id="dd-title">Delete this deal?</h2><button type="button" class="x" aria-label="Close" title="Close (Esc)" onClick={close}><Icon name="close" size={15} /></button></div>
      {/* the name in bold, what tells it from its twin after it in plain text: the name is what is typed */}
      <p class="ddtext"><b>{d.name}</b>{label.slice(d.name.length)} will be deleted with its findings and its Q&amp;A.
        Type <b>{d.name}</b> to continue.</p>
      <input class="field in" id="dd-name" placeholder="Deal name" aria-label="Deal name" value={dd.typed}
        onInput={(event) => store.ui({ deleteDeal: { ...dd, typed: event.currentTarget.value, error: '' } })}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          void next();
        }} />
      {dd.error && <p class="emptyline err" id="dd-err" role="alert">{dd.error}</p>}
      <div class="xfoot"><span class="grow" /><button type="button" class="btn sm pri" id="dd-next"
        disabled={!named} onClick={() => void next()}>Continue</button></div>
    </Modal>
  );
}
