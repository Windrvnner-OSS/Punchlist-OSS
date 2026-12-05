import { settled } from './settled';
import type { Store } from './store';
import { DEAL_LOAD_FAILED } from './dealLoadFailed';
import { dealFindings, dealQuestions, FIRM, type State } from './state';
import { checklistRows, listName } from './checklistView';
import type { ChecklistRow } from '../ports';
import { memoContent, type MemoItem, type Rating } from '../domain/memo';
import { memoDocument } from '../domain/memoDoc';
import { localYmd } from '../domain/model';
import { AI_LABEL, control } from '../control';
import { errorText, invalid, notFound, ok, fail, rejected, type Result } from '../domain/result';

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

/** Load the memo's records and checklist before asking for its summary (#1618). */
async function memoSummary(store: Store, dealId: string) {
  await Promise.all([store.loadDeal(dealId, { gaps: false }), store.refreshChecklist(dealId)]);
  const reading = store.get();
  if (reading.dealLoad[dealId] !== 'loaded') return fail({ kind: 'unreachable', message: DEAL_LOAD_FAILED });
  const checklistFailure = reading.checklistFailures[dealId];
  if (checklistFailure) return fail({ kind: 'failed', message: checklistFailure });
  return settled(() => store.services.ai.memo!(dealId));
}

type MemoDestination = { to: string; replace?: boolean };
type MemoFormat = 'docx' | 'pdf';
type MemoOutput = { path: string; format: MemoFormat };
type PendingMemo = { to: string; bytes: Uint8Array };

export const MEMO_RUNNING = 'A deal memo is already being made for this deal';
const pressed = new Set<string>();
const pendingByStore = new WeakMap<Store, Map<string, PendingMemo>>();

function pendingMemos(store: Store) {
  const pending = pendingByStore.get(store) ?? new Map<string, PendingMemo>();
  pendingByStore.set(store, pending);
  return pending;
}

async function generateMemo(store: Store, dealId: string, format: MemoFormat): Promise<Result<Uint8Array>> {
  const got = await memoSummary(store, dealId);
  if (!got.ok) return got;
  const state = store.get();
  const deal = state.deals[dealId];
  if (!deal) return fail(notFound('Deal not found'));
  const findings = dealFindings(state, dealId);
  const open = new Set(findings.filter((finding) => finding.status === 'open').map((finding) => finding.id));
  const ratings: Record<string, Rating> = Object.fromEntries(
    Object.entries(got.value.ratings).filter(([id]) => open.has(id)),
  );
  const content = memoContent({
    deal, firm: FIRM, today: localYmd(store.services.clock.now()), findings,
    questions: dealQuestions(state, dealId), checklist: memoItems(state, dealId),
    summary: got.value.summary, ratings, keyRisks: control.memo.keyRisks,
    ...(got.value.risks ? { groups: got.value.risks } : {}),
  });
  const made = await settled(() => store.services.sheets.document!(memoDocument(content, AI_LABEL)));
  return made.ok ? ok(made.value[format]) : made;
}

async function saveMemo(
  store: Store, dealId: string, { to, replace = false }: MemoDestination, format: MemoFormat,
): Promise<Result<MemoOutput>> {
  const { fs, sheets, ai } = store.services;
  if (!fs.checkPath || !fs.writePath || !sheets.document || !ai.memo) {
    return fail(rejected('The deal memo cannot be made here'));
  }
  const pending = pendingMemos(store);
  const previous = pending.get(dealId);
  const checked = await settled(() => fs.checkPath!(to, { replace }));
  if (!checked.ok) return checked;
  if (previous?.to !== to) pending.delete(dealId);
  const { stamp } = checked.value;
  const made = previous?.to === to ? ok(previous.bytes) : await generateMemo(store, dealId, format);
  if (!made.ok) return made;
  if (!store.get().deals[dealId]) {
    pending.delete(dealId);
    return fail(notFound('Deal not found'));
  }
  pending.set(dealId, { to, bytes: made.value });
  const written = await settled(() => fs.writePath!(to, made.value, { replace, stamp }));
  if (!written.ok) return written;
  pending.delete(dealId);
  return ok({ ...written.value, format });
}

export async function makeMemo(store: Store, dealId: string, input: MemoDestination): Promise<Result<MemoOutput>> {
  if (pressed.has(dealId)) return fail(rejected(MEMO_RUNNING));
  if (!store.get().deals[dealId]) return fail(notFound('Deal not found'));
  const format = input.to.split('.').at(-1)?.toLowerCase();
  if (!input.to.includes('.') || (format !== 'docx' && format !== 'pdf')) {
    return fail(invalid('Give the memo destination a .docx or .pdf extension'));
  }
  pressed.add(dealId);
  store.activity((activity) => ({ memoBusy: [...activity.memoBusy, dealId] }));
  try {
    return await saveMemo(store, dealId, input, format);
  } catch (error) {
    return fail({ kind: 'failed', message: errorText(error) });
  } finally {
    pressed.delete(dealId);
    store.activity((activity) => ({ memoBusy: activity.memoBusy.filter((id) => id !== dealId) }));
  }
}
