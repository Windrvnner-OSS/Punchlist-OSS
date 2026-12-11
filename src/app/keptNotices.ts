import type { LocalStore } from '../ports';
import { editLocal, retainUnreadable } from './localSettings';
import type { State } from './state';

/** Notices are kept on this PC until closed (Store.toast, 'kept'). */
const KEPT_NOTICES = 'kept-notices';
export type KeptNotice = { text: string; glyph: NonNullable<State['ui']['toasts'][number]['glyph']> };

function isKeptNotice(value: unknown): value is KeptNotice {
  const notice = value as Partial<KeptNotice> | null;
  return typeof notice?.text === 'string' && (notice.glyph === 'done' || notice.glyph === 'warn');
}

function editableNoticeSlots(stored: unknown, retain?: (cause: Error) => void): unknown[] {
  if (Array.isArray(stored)) return stored;
  if (stored != null) retainUnreadable(retain, 'The saved notices are not a list');
  return [];
}

export function readKeptNotices(local: LocalStore): KeptNotice[] {
  const stored = local.read(KEPT_NOTICES);
  return Array.isArray(stored) ? stored.filter(isKeptNotice) : [];
}

export function dismissKeptNotice(local: LocalStore, text: string) {
  return editLocal(local, KEPT_NOTICES, (stored, retain) =>
    editableNoticeSlots(stored, retain).filter((notice) => !isKeptNotice(notice) || notice.text !== text));
}

export function keepLocalNotice(local: LocalStore, notice: KeptNotice) {
  return editLocal(local, KEPT_NOTICES, (stored, retain) => {
    const slots = editableNoticeSlots(stored, retain);
    return slots.some((entry) => isKeptNotice(entry) && entry.text === notice.text) ? slots : [...slots, notice];
  });
}
