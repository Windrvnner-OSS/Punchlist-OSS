import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { plural } from './counts';
import { useAppState, useStore } from './hooks';
import { Icon } from './icons';
import { DocName } from './docName';
import { ReadOnlyContext } from './editField';
import { FoldersBody, FoldersActs, useFolderInput } from './foldersParts';
import { versionsWord, dealHash, dealLabel, type DealKinds } from '../app/state';
import { updateDealDialog } from '../app/dealDialogAdmission';
import { folderPathInput } from '../app/folderPathInput';
import { useNewDealDraft } from './useNewDealDraft';
import { PickList } from './pickList';
import { FOLDER_LABEL_MAX, dealNameRoom } from '../app/commands/deals';
import { dealFormNeedsName, folderName, patchDealForm, type DealForm } from '../app/dealFolders';
import { typedDeleteNameMatches } from '../app/dealDeleteName';
import { checkpointWindowDraft, windowCatalog, type WindowCatalog } from '../app/windowCatalog';
import { folderRequestTookPath } from '../app/windowFolders';
import { confirmDeleteDeal, createdDealFor, headerOnlyDeal } from '../app/dealSetup';
import { useWindowApproval } from './windowApproval';
import { checklistListCounts } from '../app/dealCounts';
import { TwinConfirm } from './twin';
import type { Deal, Folder } from '../domain/model';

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

/** Keep it puts the focus back on the × that asked, once the Folders dialog is back */
const backTo = (path: string) => requestAnimationFrame(() => {
  const xs = [...document.querySelectorAll<HTMLElement>('#folders .fdrow .x')];
  xs.find((b) => b.getAttribute('aria-label') === `Remove ${path}`)?.focus();
});
/** Enter in the New deal name and counterparty fields moves on to Browse instead of creating the deal */
const enterToBrowse = (e: KeyboardEvent) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  document.getElementById('nd-browse')?.focus();
};

function useDealFormReceipts(
  store: ReturnType<typeof useStore>, form: DealForm, existing: Deal | null, close: () => void,
) {
  // The busy flag and the error belong to the write, so they bypass the edit admission that a busy form applies.
  const set = (patch: Partial<DealForm>) => patchDealForm(store, patch);
  const [removing, setRemoving] = useState<Pick<Folder, 'path' | 'label'> | null>(null);
  const approval = useWindowApproval(store, existing?.id ?? 'create');
  const created = (opId: string) => {
    const deal = createdDealFor(store, opId);
    if (!deal) return;
    close();
    location.hash = dealHash(store.get().prefs, deal.id);
  };
  const createHeader = async () => {
    set({ busy: true, error: '' });
    const { name, counterparty, kinds } = form;
    const result = await approval.ask({ name: 'CreateDeal', input: { name, counterparty, ...kinds } },
      (error) => set({ error: error.message }));
    set({ busy: false });
    if (result?.kind === 'command') created(result.opId);
  };
  const createAnyway = async () => {
    set({ busy: true });
    const result = await approval.approve(undefined, (error) => set({ error: error.message }));
    set({ busy: false });
    if (result?.ok && result.value.kind === 'command') created(result.value.opId);
  };
  const askRemove = (folder: Folder) => {
    if (!existing) return;
    setRemoving({ path: folder.path, label: folder.label.trim() || folderName(folder.path) });
    void approval.ask({ name: 'RemoveFolder', input: { dealId: existing.id, path: folder.path } });
  };
  const keepFolder = () => {
    approval.cancel();
    if (removing) backTo(removing.path);
    setRemoving(null);
  };
  const removeFolder = async () => {
    await approval.approve();
    setRemoving(null);
  };
  const twin = !existing && approval.preview?.affected[0];
  const dialog = existing && removing && approval.preview ? <AskFirst
    ask={`Remove ${removing.label} from ${existing.name}?`} go="Remove"
    onKeep={keepFolder} onGo={() => void removeFolder()} />
    : twin ? <TwinConfirm found={{ dealId: twin.id, named: true }} kinds={form.kinds}
      back={approval.cancel} anyway={() => void createAnyway()} /> : null;
  return { askRemove, createHeader, dialog };
}

export function NewDealDialog() {
  const store = useStore();
  const s = useAppState();
  const nd = s.ui.newDeal!;
  const existing = nd.forDeal ? s.deals[nd.forDeal] : null;
  const { dispatch, confirm } = windowCatalog(store);
  const [field] = useState(folderPathInput);
  const [path, showPath] = useState(field.get);
  const [pasting, setPasting] = useState(false);
  const folderInput = { webkitdirectory: true, directory: true };
  const set = (patch: Partial<typeof nd>) => updateDealDialog(store, patch);
  // once Create has been pressed the deal is being written and cannot be called back: Escape, the × and a click outside
  // wait for it, rather than closing as if canceled while the deal is made anyway
  const creating = () => !!store.get().ui.newDeal?.busy;
  const setPath = (text: string) => {
    if (creating()) return;
    field.set(text);
    showPath(text);
  };
  // the New deal form is kept on this PC as it changes, folders still to be read included (#55, #113)
  const putBack = (fields: Partial<typeof nd>, typed: string) => {
    set(fields);
    setPath(typed);
    setPasting(!!typed);
  };
  const kept = useNewDealDraft({ nd, path, restore: putBack, read: (p) => addPath(p) });
  const scanning = kept.waiting.length > 0;
  const { browse, onFiles, onDrop, fileRef } = useFolderInput(dispatch, kept.draft);
  // dismissed rather than canceled: what was typed comes back the next time the dialog opens
  const dismiss = () => {
    if (creating()) return;
    const current = store.get().ui.newDeal;
    if (current) kept.keepNow(current, field.get());
    store.ui({ newDeal: null });
  };
  // the deal's own details are in a clash: its folder labels are read-only until that clears
  const inherited = useContext(ReadOnlyContext);
  const conflict = existing && s.conflicts[existing.id];
  const locked = conflict
    ? `${existing.name} has ${versionsWord(conflict.versions.length).toLowerCase()}. Choose one first`
    : inherited;

  const complete = () => {
    const current = store.get().ui.newDeal;
    if (current?.saved) kept.settle(current.saved, current, field.get());
    else if (!existing) void checkpointWindowDraft(store, { kind: 'newDeal', draft: null });
    store.ui({ newDeal: null });
  };
  const { askRemove, createHeader, dialog: receiptDialog } = useDealFormReceipts(store, nd, existing, complete);
  const { addPath, addTyped, create, finish } = dealFolderActions(store, kept.draft, field, showPath, complete);
  // "paste a path" shows the path field and puts the focus in it
  const pastePath = () => {
    setPasting(true);
    requestAnimationFrame(() => document.getElementById('nd-path')?.focus());
  };
  const needName = dealFormNeedsName(nd);
  const paste = pasting && <PasteField path={path} setPath={setPath} add={() => void addTyped()} busy={scanning} />;
  const busy = nd.busy || scanning;
  if (receiptDialog) return receiptDialog;
  const receipt = nd.twinReceipt;
  if (receipt && nd.twin && s.deals[nd.twin.dealId]) {
    return <TwinConfirm found={nd.twin} kinds={nd.kinds}
      back={() => void dispatch({ name: 'BackFromDealTwin', input: { receipt } })}
      anyway={() => void confirm(receipt, { kind: 'approve' }).then(finish)} />;
  }
  const heading = existing
    ? { label: 'Folders', title: `Folders on ${existing.name}` }
    : { label: 'New deal', title: 'New Deal' };
  return (
    <Modal onClose={dismiss} label={heading.label} className="nddlg">
      {/* one dialog style: the title with the round × beside it, and no Cancel or Close button; the × dismisses, as Escape does */}
      <div class="shead"><h2 id="nd-title">{heading.title}</h2><button
        type="button" class="x" id="nd-x" aria-label="Close" title="Close (Esc)" onClick={dismiss}><Icon name="close"
        size={15} /></button></div>
      <fieldset disabled={nd.busy} inert={nd.busy} style={{ display: 'contents' }}>
        {!existing && <NewDealFields nd={nd} set={set} />}
        {/* Folders: the deal's folders, those waiting under To Add, then the drop area */}
        {existing
          ? <FoldersBody deal={existing} locked={locked} ask={askRemove} waiting={nd.folders}
            onDrop={onDrop} pastePath={pastePath} paste={paste} />
          : <NewDealFolderBox folders={nd.folders} onDrop={onDrop} browse={browse}
            pastePath={pastePath} paste={paste} dispatch={dispatch} />}
        <input ref={fileRef} type="file" id="nd-file" hidden {...folderInput}
          onChange={onFiles} />
      </fieldset>
      {/* what went wrong is said beside the buttons, which stay in view however long the list is */}
      {existing
        ? <FoldersActs error={nd.error} waiting={nd.folders.length > 0} busy={busy} browse={browse} add={create} />
        : <CreateDealFoot error={nd.error} needName={needName} waiting={nd.folders.length > 0}
          busy={busy} create={() => headerOnlyDeal({ form: nd, typed: field.get() }) ? createHeader() : create()} />}
    </Modal>
  );
}

function NewDealFields({ nd, set }: { nd: DealForm; set: (patch: Partial<DealForm>) => void }) {
  return (
    <> <div class="ndtop"><div><label class="lbl" for="nd-name">Name</label>
        <input class="field" id="nd-name" placeholder="Project name" maxLength={dealNameRoom(nd.name)} value={nd.name}
          onInput={(e) => set({ name: (e.currentTarget as HTMLInputElement).value })} onKeyDown={enterToBrowse} /></div>
        <div><label class="lbl" for="nd-cp">Counterparty</label>
        <input class="field" id="nd-cp" value={nd.counterparty ?? ''}
          onInput={(e) => set({ counterparty: (e.currentTarget as HTMLInputElement).value })}
          onKeyDown={enterToBrowse} /></div></div>
        <Kinds kinds={nd.kinds ?? {}} set={(kinds) => set({ kinds })} /></>
  );
}

function dealFolderActions(
  store: ReturnType<typeof useStore>, draft: ReturnType<typeof useNewDealDraft>['draft'],
  field: ReturnType<typeof folderPathInput>, showPath: (path: string) => void, close: () => void,
) {
  const { dispatch } = windowCatalog(store);
  const addPath = (path: string) => dispatch({ name: 'ScanDealFolder', input: { draft, path } });
  // what was typed stays in the field unless it was added: a path that could not be read can be corrected, not retyped.
  // A path typed while the scan was running stays too: only the path that was added is cleared (#35).
  const addTyped = async () => {
    const typed = field.get();
    if (folderRequestTookPath(await addPath(typed))) showPath(field.clear(typed));
  };
  const finish = (result: Awaited<ReturnType<WindowCatalog['dispatch']>>) => {
    if (!result.ok || result.value.kind !== 'folderWorkflow' || !result.value.done) return;
    close();
    if (result.value.dealId) location.hash = dealHash(store.get().prefs, result.value.dealId);
  };
  const create = async () => {
    const typed = field.get();
    const result = await dispatch({ name: 'SubmitDealFolders', input: { draft, typed } });
    if (folderRequestTookPath(result)) showPath(field.clear(typed));
    finish(result);
  };

  return { addPath, addTyped, create, finish };
}

function NewDealFolderBox({ folders, onDrop, browse, pastePath, paste, dispatch }: {
  folders: DealForm['folders'];
  onDrop: (event: DragEvent) => void;
  browse: () => void;
  pastePath: () => void;
  paste: preact.ComponentChildren;
  dispatch: WindowCatalog['dispatch'];
}) {
  return (
    <>
      <div class="lbl" id="nd-flbl">Folders</div>
      <div class="nddrop" role="group" aria-labelledby="nd-flbl" onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
        {folders.length > 0 && <div class="ndhd" aria-hidden="true">
          <span>Folder</span><span>Label</span><span>Files</span><span />
        </div>}
        {folders.map((folder) => (
          <div class="ndrow" key={folder.path}>
            <span class="p"><DocName name={folder.path} /></span>
            <input class="lab" aria-label="Label" maxLength={FOLDER_LABEL_MAX} value={folder.label}
              onInput={(event) => void dispatch({
                name: 'RenameWaitingFolder', input: { path: folder.path, label: event.currentTarget.value },
              })} />
            <span class="cnt">{plural(folder.files, 'file')} · {folder.size}</span>
            <button type="button" class="x" aria-label="Remove"
              onClick={() => void dispatch({ name: 'RemoveWaitingFolder', input: { path: folder.path } })}>
              <Icon name="close" size={12} />
            </button>
          </div>
        ))}
        {/* New Deal's folder box ends in two buttons; Paste a Path focuses the field it shows */}
        <div class="ndadd">
          <button type="button" class="btn sm" id="nd-browse" title="Or drop folders here"
            onClick={() => void browse()}>
            <Icon name="import" size={14} />Choose Folders…
          </button>
          <button type="button" class="btn sm" id="nd-paste" onClick={pastePath}>Paste a Path</button>
        </div>
        {paste}
      </div>
    </>
  );
}

function CreateDealFoot({ error, needName, waiting, busy, create }: {
  error: string;
  needName: boolean;
  waiting: boolean;
  busy: boolean;
  create: () => void;
}) {
  const why = needName ? 'Give the deal a name' : undefined;
  return (
    <div class="acts">
      {error && <p class="emptyline err" id="nd-err" role="alert">{error}</p>}
      <span class="needs" id="nd-need" title={why}>
        <button type="button" class="btn pri" id="nd-create" disabled={busy || needName}
          aria-description={why} onClick={() => void create()}>
          {waiting ? 'Create and Start Indexing' : 'Create'}
        </button>
      </span>
    </div>
  );
}

/** The path field "paste a path" shows: Enter or Add reads the folder, and what was typed stays until it is added */
function PasteField({ path, setPath, add, busy }: {
  path: string;
  setPath: (path: string) => void;
  add: () => void;
  busy: boolean;
}) {
  const placeholder = `C:\\Deals\\Atlas\\VDR export`;
  const enter = (e: KeyboardEvent) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    add();
  };
  return (
    <div class="ndpaste">
      <input class="field" id="nd-path" aria-label="Folder path" placeholder={placeholder} value={path}
        onInput={(e) => setPath((e.currentTarget as HTMLInputElement).value)} onKeyDown={enter} />
      <button type="button" class="btn sm" id="nd-addpath" disabled={busy} onClick={add}>Add</button>
    </div>
  );
}

/**
 * The deal's structure, sector and technology on the New deal form, picked from the firm's lists so the deal starts with
 * their items. A layer the firm has no lists for is typed, as on the Overview. Always shown, lists or not,
 * so a deal is never created only to be set up afterwards.
 */
function Kinds({ kinds, set }: { kinds: DealKinds; set: (k: DealKinds) => void }) {
  const state = useAppState();
  const field = (label: string, k: keyof DealKinds) => {
    const names = checklistListCounts(state, k);
    return (<div><span class="lbl" id={`nd-${k}-l`}>{label}</span>{names.length
      ? <PickList id={`nd-${k}`} className="field" label={label} names={names} cur={kinds[k] ?? ''} empty="None" float end={k === 'technology'} onPick={(v) => set({ [k]: v })} />
      : <input class="field" id={`nd-${k}`} aria-labelledby={`nd-${k}-l`} placeholder="Not set" value={kinds[k] ?? ''} onInput={(e) => set({ [k]: (e.currentTarget as HTMLInputElement).value })} />}</div>);
  };
  return <div class="ndpicks" role="group" aria-label="What kind of deal">{field('Structure', 'product')}{field('Sector', 'sector')}{field('Technology', 'technology')}</div>;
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
  // The live dialog is read, not this render's copy: Enter can arrive before the typed name has been drawn.
  const next = async () => {
    const live = store.get().ui.deleteDeal;
    if (!live?.receipt || live.busy || !typedDeleteNameMatches(live.typed, d.name)) return;
    await confirmDeleteDeal(store, live.receipt, { kind: 'typeName', name: live.typed });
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
