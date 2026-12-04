import { createNoticeIntent } from './undoNotice';
/**
 * Making the deal memo: one press, nothing marked by hand. The backend gives the model-written
 * parts (a summary, a rating of each open finding, and the findings grouped into risks, the key ones written up); the rest is taken from the records as they stand when it
 * is made (domain/memo), laid out (domain/memoDoc) and made into Word or PDF through LibreOffice. The save dialog opens
 * first, where the person picks Word or PDF, so canceling it costs nothing; then the deal's button spins while the memo
 * is made and written. Nothing is changed by it.
 */
import { settled } from './settled';
import type { Store } from './store';
import { DEAL_LOAD_FAILED } from './dealLoadFailed';
import { dealFindings, dealQuestions, FIRM, type State } from './state';
import { checklistRows, listName } from './checklistView';
import type { ChecklistRow, FileSave, SavedFile } from '../ports';
import { memoContent, type MemoItem, type Rating } from '../domain/memo';
import { memoDocument } from '../domain/memoDoc';
import { safeFileName } from '../domain/importExport';
import { localYmd } from '../domain/model';
import { AI_LABEL, SERVICE, control } from '../control';
import { errorText, failedWith, ok, fail, rejected, notFound, type Failure, type Result } from '../domain/result';

/**
 * The checklist as the memo counts it: each row under the list it comes from (the first of its lists, general first, as
 * the Checklist page groups it), standing as Overview counts it through the shared `checklistRows`: items added since
 * the last check are not settled yet, and turned-off items count as off (#1064).
 */
export function memoItems(s: State, dealId: string): MemoItem[] | null {
  if (!Array.isArray(s.checklists[dealId])) return null;
  const { active, offRows, kinds } = checklistRows(s, dealId);
  if (!active.length && !offRows.length) return null;
  // a deleted finding's item still counts as to resolve, as on the Overview
  const kindOf = (id: string) => {
    const kind = kinds.get(id)!;
    return kind === 'gone' ? 'finding' : kind;
  };
  const item = (r: ChecklistRow, kind: MemoItem['kind']): MemoItem =>
    ({ text: r.text, list: listName(s.items[r.id]), kind, ...(r.need ? { need: r.need } : {}) });
  return [...active.map((r) => item(r, kindOf(r.id))), ...offRows.map((r) => item(r, 'off'))];
}

const WORD = { label: 'Word document', ext: 'docx' };
const PDF = { label: 'PDF', ext: 'pdf' };
type MemoReply = Awaited<ReturnType<NonNullable<Store['services']['ai']['memo']>>>;
type MemoSummary = Extract<MemoReply, { ok: true }>['value'];
type MemoWrite = { id: string; bytes: Uint8Array; name: string; kind: typeof WORD };

async function writeMemo(store: Store, memo: MemoWrite): Promise<Result<SavedFile>> {
  return settled(
    () => store.services.fs.writePicked!(memo.id, memo.bytes),
    (error) => failedWith('Couldn’t save the file', error),
  );
}

/** Load the memo's records and checklist before asking for its summary (#1618). */
async function memoSummary(store: Store, dealId: string, live: () => boolean) {
  await Promise.all([store.loadDeal(dealId, { gaps: false }), store.refreshChecklist(dealId)]);
  if (!live()) return fail(notFound('Catalog session is no longer available'));
  const reading = store.get();
  if (reading.dealLoad[dealId] !== 'loaded') return fail({ kind: 'unreachable', message: DEAL_LOAD_FAILED });
  const checklistFailure = reading.checklistFailures[dealId];
  if (checklistFailure) return fail({ kind: 'failed', message: checklistFailure });
  return settled(() => store.services.ai.memo!(dealId));
}

/** Ask where to save the memo, then make it there. `writing` receives the converted bytes before the picked write. */
export async function makeMemo(
  store: Store,
  dealId: string,
  working: () => void = () => {},
  writing: (memo: MemoWrite) => void = () => {},
  live = () => true,
): Promise<Result<FileSave>> {
  const { ai, sheets, fs } = store.services;
  const at = store.get().deals[dealId]; if (!at) return fail({ kind: 'notFound', message: 'Deal not found' });
  if (!ai.memo) return fail({ kind: 'failed', message: 'The deal memo cannot be made here' });
  const name = safeFileName(`${at.name} deal memo`);
  // the dialog first: nothing is asked of the model until the person has said where it goes
  const two = sheets.document && fs.pickSave && fs.writePicked;
  const pick = two ? await settled(() => fs.pickSave!(name, [WORD, PDF])) : null;
  if (!live()) return ok('canceled');
  if (pick && !pick.ok) return pick;
  if (pick && !pick.value) return ok('canceled');
  working();
  const got = await memoSummary(store, dealId, live);
  if (!live()) return ok('canceled');
  if (!got.ok) return got;
  const layout = layoutMemo(store, dealId, got.value);
  if (!layout.ok) return layout;
  const fodt = layout.value;
  // without LibreOffice (the browser stand-in) the memo is saved as the OpenDocument text it was laid out as
  if (!sheets.document) {
    return fs.save(`${name}.fodt`, new TextEncoder().encode(fodt), 'application/vnd.oasis.opendocument.text');
  }
  return saveConvertedMemo(store, fodt, { name, picked: pick?.value, live, writing });
}

type MemoDestination = {
  name: string;
  picked?: { id: string; ext: string } | null;
  live: () => boolean;
  writing: (memo: MemoWrite) => void;
};

async function saveConvertedMemo(
  store: Store, fodt: string, { name, picked, live, writing }: MemoDestination,
): Promise<Result<FileSave>> {
  const made = await settled(() => store.services.sheets.document!(fodt));
  if (!live()) return ok('canceled');
  if (!made.ok) return made;
  if (picked) {
    const { id, ext } = picked;
    const kind = ext === 'pdf' ? PDF : WORD;
    const memo = { id, bytes: kind === PDF ? made.value.pdf : made.value.docx, name, kind };
    writing(memo);
    return live() ? writeMemo(store, memo) : ok('canceled');
  }
  const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  return store.services.fs.save(`${name}.docx`, made.value.docx, mime);
}

function layoutMemo(store: Store, dealId: string, summary: MemoSummary): Result<string> {
  const state = store.get();
  const deal = state.deals[dealId];
  if (!deal) return fail(notFound('Deal not found'));
  const findings = dealFindings(state, dealId);
  const open = new Set(findings.filter((finding) => finding.status === 'open').map(({ id }) => id));
  const ratings: Record<string, Rating> = Object.fromEntries(
    Object.entries(summary.ratings).filter(([id]) => open.has(id)),
  );
  const content = memoContent({
    deal, firm: FIRM, today: localYmd(store.services.clock.now()), findings, ratings,
    questions: dealQuestions(state, dealId), checklist: memoItems(state, dealId),
    summary: summary.summary, keyRisks: control.memo.keyRisks, ...(summary.risks ? { groups: summary.risks } : {}),
  });
  return ok(memoDocument(content, AI_LABEL));
}

export type MemoOpen = { pickedFileId: string };
type SavedMemo = { status: 'saved'; file: SavedFile; open?: MemoOpen };
type CanceledMemo = { status: 'canceled' };
type PendingMemo = { status: 'pending'; error: Failure; retry: () => Promise<MemoSaveOutcome> };
export type MemoSaveOutcome = SavedMemo | PendingMemo | CanceledMemo;

/** #1739: Open uses the shell's written-file capability and returns the shell's refusal or error. */
export function openMemo(store: Store, { pickedFileId }: MemoOpen): Promise<Result<'opened'>> {
  return settled(() => store.services.fs.openPicked?.(pickedFileId)
    ?? Promise.resolve(fail(notFound('Opening the saved memo is unavailable'))));
}

function savedMemo(store: Store, file: SavedFile, memo?: MemoWrite): SavedMemo {
  const open = memo && store.services.fs.openPicked ? { pickedFileId: memo.id } : undefined;
  return { status: 'saved', file, ...(open ? { open } : {}) };
}

// #1739: saveMemo exposes the picked-file ID after the write succeeds.
function memoSaved(store: Store, { open }: SavedMemo) {
  const action = open ? createNoticeIntent(store, 'Open', async () => {
    const result = await openMemo(store, open);
    if (!result.ok) store.toast(result.error.message, 'warn');
    return ok({ kind: 'action', data: null });
  }) : undefined;
  store.toast('Deal memo saved', 'done', action);
}

const pendingMemos = new WeakMap<Store, PendingMemo[]>();

async function chooseMemoDestination(store: Store, memo: MemoWrite): Promise<Result<MemoWrite | null>> {
  try {
    const picked = await settled(() => store.services.fs.pickSave!(memo.name, [memo.kind]));
    if (!picked.ok) return picked;
    return ok(picked.value ? { ...memo, id: picked.value.id } : null);
  } catch (error) {
    return failedWith('Couldn’t choose where to save the memo', error);
  }
}

// #1739: Each retry owns one attempt and advances to a fresh intent if the write is still pending.
function pendingMemo(store: Store, memo: MemoWrite, error: Failure, live: () => boolean): PendingMemo {
  let attempted: ReturnType<PendingMemo['retry']> | undefined;
  return { status: 'pending', error, retry: () => (attempted ??= retryMemoWrite(store, memo, error, live)) };
}

/** A changed destination needs a new choice. The converted memo survives a canceled Save As dialog. */
async function retryMemoWrite(
  store: Store, memo: MemoWrite, error: Failure, live: () => boolean,
): Promise<MemoSaveOutcome> {
  if (!live()) return { status: 'canceled' };
  if (error.kind === 'conflict') {
    const chosen = await chooseMemoDestination(store, memo);
    if (!live()) return { status: 'canceled' };
    if (!chosen.ok) return pendingMemo(store, memo, { kind: 'conflict', message: chosen.error.message }, live);
    if (!chosen.value) return pendingMemo(store, memo, error, live);
    memo = chosen.value;
  }
  const saved = await writeMemo(store, memo);
  return saved.ok ? savedMemo(store, saved.value, memo) : pendingMemo(store, memo, saved.error, live);
}

/** Show one notice at a time so identical notices cannot replace other pending memo saves (#656). */
function showPendingMemo(store: Store, queue: PendingMemo[]) {
  const next = queue[0];
  if (!next) {
    pendingMemos.delete(store);
    return;
  }
  let retrying = false;
  const retry = async () => {
    if (retrying) return;
    retrying = true;
    store.dismissToast(notice);
    const result = await next.retry();
    if (result.status === 'pending') queue[0] = result;
    else {
      if (result.status === 'saved') memoSaved(store, result);
      queue.shift();
    }
    showPendingMemo(store, queue);
  };
  const label = next.error.kind === 'conflict' ? 'Save As…' : 'Retry';
  // #1739: A pending write already has the converted bytes and only needs the local file service.
  const requiresSignIn = false;
  const action = createNoticeIntent(store, label, async () => {
    await retry();
    return ok({ kind: 'action', data: null });
  }, requiresSignIn);
  const notice = store.toast(next.error.message, 'warn', action, 'stays');
  const stopWatching = store.subscribe(() => {
    if (store.get().ui.toasts.some((toast) => toast.id === notice)) return;
    stopWatching();
    if (retrying) return;
    queue.shift();
    showPendingMemo(store, queue);
  });
}

function memoNotSaved(store: Store, pending: PendingMemo) {
  const queue = pendingMemos.get(store);
  if (queue) {
    queue.push(pending);
    return;
  }
  const first = [pending];
  pendingMemos.set(store, first);
  showPendingMemo(store, first);
}

export const MEMO_RUNNING = 'A deal memo is already being made for this deal';
const pressed = new Set<string>();   // deals whose memo is under way, from the press (the dialog included) to the notice

/** One memo at a time per deal; a memo that throws comes back as a failure, and its deal is free again. */
export async function memoOnce(
  store: Store,
  dealId: string,
  working?: () => void,
  writing?: (memo: MemoWrite) => void,
  live?: () => boolean,
): Promise<Result<FileSave>> {
  if (pressed.has(dealId)) return fail(rejected(MEMO_RUNNING));
  pressed.add(dealId);
  try {
    return await makeMemo(store, dealId, working, writing, live);
  } catch (error) {
    return fail({ kind: 'failed', message: errorText(error) });
  } finally {
    pressed.delete(dealId);
  }
}

/** #1739: Keep converted bytes with the retry, and expose the picked-file ID only after a successful write. */
export async function saveMemo(
  store: Store, dealId: string, working?: () => void, live = () => true,
): Promise<Result<MemoSaveOutcome>> {
  const attempt: { memo?: MemoWrite } = {};
  const result = await memoOnce(store, dealId, working, (memo) => { attempt.memo = memo; }, live);
  if (!result.ok) return attempt.memo ? ok(pendingMemo(store, attempt.memo, result.error, live)) : result;
  if (result.value === 'canceled') return ok({ status: 'canceled' });
  return ok(savedMemo(store, result.value, attempt.memo));
}

/** Show progress from the save dialog through the first write, one memo at a time per deal. */
export async function runMemo(store: Store, dealId: string, live = () => true): Promise<void> {
  if (!live() || pressed.has(dealId)) return;
  const working = () => store.activity((ui) => ({ memoBusy: [...ui.memoBusy, dealId] }));
  const result = await saveMemo(store, dealId, working, live);
  store.activity((ui) => ({ memoBusy: ui.memoBusy.filter((id) => id !== dealId) }));
  if (result.ok) {
    if (result.value.status === 'saved') memoSaved(store, result.value);
    if (result.value.status === 'pending') memoNotSaved(store, result.value);
    return;
  }
  const retry = createNoticeIntent(store, 'Retry', async () => {
    await runMemo(store, dealId, live);
    return ok({ kind: 'action', data: null });
  });
  const why = result.error.kind === 'unreachable' ? `${SERVICE} could not be reached` : result.error.message;
  store.toast(`Couldn’t make the deal memo: ${why}`, 'warn', retry);
}
