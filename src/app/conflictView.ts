import { key, type ListItem, type ListRecord } from '../domain/checklist';
import type { ImportField } from '../domain/importExport';
import { differingFields, firstReadableVersionData } from '../domain/versions';
import { type Conflict, type State } from './state';
import { conflictLabel } from './recordLabel';

/** The record's own title, as its page shows it. */
export function conflictTitle(state: State, conflict: Conflict): string {
  const data = firstReadableVersionData(conflict.versions) as { title?: string; text?: string } | undefined;
  const { id, kind } = conflict;
  if (kind === 'finding') return state.findings[id]?.title ?? data?.title ?? '';
  if (kind === 'question') return state.questions[id]?.text ?? data?.text ?? '';
  if (kind === 'item') return state.items[id]?.text ?? data?.text ?? '';
  return conflictLabel(state, conflict);
}

/** Count what this version holds and what a person would set aside by choosing it. */
export function compareChecklistVersion(
  state: Pick<State, 'conflicts'>, record: ListRecord, items: ListRecord['items'] = [],
) {
  const others = (state.conflicts[record.id]?.versions ?? [])
    .map((version) => version.data as ListRecord | null)
    .filter((other): other is ListRecord => !!other && other !== record && other.items !== items);
  const mine = new Set(items.map((item) => key(item.text)));
  const theirs = new Set(others.flatMap((other) => other.items.map((item) => key(item.text))));
  const only = items.filter((item) => !theirs.has(key(item.text)));
  const lacking = new Map<string, ListRecord['items'][number]>();
  for (const other of others) {
    for (const item of other.items) {
      const itemKey = key(item.text);
      if (!mine.has(itemKey) && !lacking.has(itemKey)) lacking.set(itemKey, item);
    }
  }
  const same = others.length > 0 && !only.length && !lacking.size
    && others.every((other) => new Set(other.items.map((item) => key(item.text))).size === theirs.size);
  return {
    count: items.length, compared: others.length > 0, same,
    only: preview(only), lacks: preview([...lacking.values()]),
  };
}

function preview(items: ListItem[]) {
  const names = items.slice(0, 5).map(({ text }) => text);
  return { count: items.length, names, more: items.length - names.length };
}

/**
 * The fields shown for each version, from the record's fields in reading order. Changed on two PCs: the fields that
 * differ. With a delete: the first two fields any readable version holds, so a person sees what each choice keeps,
 * and the status rides on the line under the PC's name rather than taking a row of its own.
 */
export function comparedFields(conflict: Pick<Conflict, 'versions'>, fields: readonly string[]) {
  const withDelete = conflict.versions.some((version) => version.deleted);
  // a deleted version shows the words it held (the deleting PC's copy) when it has them
  const readable = conflict.versions.filter((version) => !version.deleted || version.data);
  const values = readable.map((version) => version.data as Record<string, unknown> | null);
  if (!withDelete) return { shown: differingFields(values, fields), statusOnLine: false };
  const held = (field: string) => values.some((data) => data && String(data[field] ?? '').trim());
  const shown = fields.filter((field) => field !== 'status').slice(0, 2).filter(held);
  return { shown, statusOnLine: true };
}

/**
 * Where a record sits in its queue (the stepper's "n of total"): its index, or `whenAbsent` (-1) when it is not in it.
 * The queue holds records or their ids. Shared by the two-versions panel and the Resolve dialog.
 */
export function queuePosition(queue: readonly (string | { id: string })[], id: string, whenAbsent = -1): number {
  const at = queue.findIndex((entry) => (typeof entry === 'string' ? entry : entry.id) === id);
  return at < 0 ? whenAbsent : at;
}

type VersionSide = Pick<Conflict['versions'][number], 'id' | 'from' | 'deleted' | 'here'>;

/** The PCs that changed a record and the PCs that deleted it, each as "A and B" (empty when none). */
export function changedAndDeletedOn(versions: readonly VersionSide[]) {
  const named = (deleted: boolean) => versions.filter((version) => !!version.deleted === deleted)
    .map((version) => version.from).join(' and ');
  return { changedOn: named(false), deletedOn: named(true) };
}

/** The versions a choice sets aside, named for the Keep tooltip ("This PC’s version and Bo’s version"). */
export function otherVersionsLabel(versions: readonly VersionSide[], picked: string | null): string {
  return versions.filter((version) => version.id !== picked)
    .map((version) => `${version.here ? 'This PC' : version.from}’s version`).join(' and ');
}

/** The version a person picked, if any. */
export function pickedVersion<T extends { id: string }>(versions: readonly T[], picked: string | null): T | undefined {
  return versions.find((version) => version.id === picked);
}

/** The screen's fields (key first) that the app chose to compare, in the screen's order. */
export function shownFields<T extends readonly [string, ...unknown[]]>(fields: readonly T[], shown: readonly string[]) {
  return fields.filter(([key]) => shown.includes(key));
}

/** The status field when it rides on the line under a PC's name instead of taking a row. */
export function statusField<T extends readonly [string, ...unknown[]]>(fields: readonly T[], statusOnLine: boolean) {
  return statusOnLine ? fields.find(([key]) => key === 'status') : undefined;
}

/** The cells the Q&A log kept for a question: whether one is the response, and the other fields. */
export function keptFieldKeys(kept: Record<string, string>) {
  return {
    hasResponse: 'response' in kept,
    others: (Object.keys(kept) as ImportField[]).filter((field) => field !== 'response'),
  };
}


export function conflictValue(data: unknown, key: string): unknown {
  if (data && typeof data === 'object' && key in data) return (data as Record<string, unknown>)[key];
}
