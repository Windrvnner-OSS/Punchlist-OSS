import { responseWithCitations } from '../domain/cite';
/**
 * Field saves: which record and field a save of one field is of, and what that field holds now, so the Store can
 * tell a later save of a field from an earlier one, and whether the field moved while a save waited its turn.
 */
import type { State } from './state';

/**
 * Which field a field's save is of (record and field), so a later save of it is known to replace an earlier one; null
 * for anything else. A deal's edit names every field it sets. A finding's edit is not here: it writes only what changed
 * from the form's start, so a later edit need not carry an earlier one's change.
 */
export function fieldKey(command: string, input: unknown): string | null {
  const i = (input ?? {}) as Record<string, unknown>;
  if (command === 'EditQuestionField') return `${command}:${i.questionId}:${i.field}`;
  if (command === 'SetResponse') return `${command}:${i.questionId}`;
  if (command !== 'EditDeal') return null;
  const fields = Object.keys(i).filter((k) => k !== 'dealId').sort().join(',');
  const folder = JSON.stringify((i.folder as { path?: unknown } | undefined)?.path ?? '');
  return `${command}:${i.dealId}:${fields}:${folder}`;
}
/**
 * A field save's field as the record holds it now, so the Store can tell whether it has changed since the person's text
 * was typed over it; undefined when the record is not here or the save is not of one text field.
 */
export function fieldValue(state: State, command: string, input: unknown): string | undefined {
  const i = (input ?? {}) as Record<string, unknown>;
  if (command === 'EditQuestionField' || command === 'SetResponse') {
    const question = state.questions[i.questionId as string];
    if (command === 'SetResponse') return question && responseWithCitations(question);
    const fields = question as unknown as Record<string, unknown> | undefined;
    const v = fields?.[i.field as string];
    return typeof v === 'string' ? v : undefined;
  }
  if (command === 'EditDeal') {
    const d = state.deals[i.dealId as string];
    const keys = Object.keys(i).filter((k) => k !== 'dealId');
    if (!d || keys.length !== 1) return undefined;
    if (keys[0] === 'folder') {
      return d.folders.find((f) => f.path === (i.folder as { path?: unknown } | undefined)?.path)?.label;
    }
    const v = (d as unknown as Record<string, unknown>)[keys[0]];
    return typeof v === 'string' ? v : undefined;
  }
  return undefined;
}
/**
 * a field's save waiting its turn: the field's value and its record's rev as last seen, and whether it has moved since
 * the save was sent
 */
export type FieldWait = {
  command: string; input: unknown; last: string | undefined; rev: number | undefined; clash: boolean; moved: boolean;
};
/** the record a field save is of: the question, or the deal */
export const fieldRecord = (input: unknown) => {
  const i = (input ?? {}) as { questionId?: unknown; dealId?: unknown };
  return String(i.questionId ?? i.dealId ?? '');
};
/**
 * Whether a record's rev went from `was` to `now` by more than one version: several changes read at once (one sync),
 * so the field may have moved and come back between them unseen. Unknown on either side is no jump.
 */
export const jumped = (was: number | undefined, now: number | undefined) =>
  was !== undefined && now !== undefined && now !== was && now !== was + 1;
