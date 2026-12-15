import { validChecklistParts, type ChecklistWording } from '../domain/checklistImport';
import { overTarget } from '../domain/importExport';
import { unreadBecause } from './aiFailure';

/** Read one proposal of a reword reply while keeping the wording verbatim: a rewording, a split, or nothing. */
export function readRewordWording(entry: Record<string, unknown>, original: string): ChecklistWording | undefined {
  const { text, parts } = entry;
  if (typeof text === 'string' && overTarget(text)) {
    throw unreadBecause('A reworded item was over its length target.');
  }
  if ('parts' in entry) {
    if ('text' in entry || !Array.isArray(parts) || !validChecklistParts(parts, original)) return;
    if (parts.some((part) => overTarget(part))) {
      throw unreadBecause('A reworded item was over its length target.');
    }
    return { parts };
  }
  if (typeof text === 'string' && text.trim() && text.trim() !== original.trim()) return { text };
}
