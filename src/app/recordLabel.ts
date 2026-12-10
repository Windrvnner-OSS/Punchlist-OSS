import type { RecordKind } from '../domain/model';
import { firstReadableVersionData } from '../domain/versions';
import type { RecordConflict, State } from './state';

/** The fields a version of a record may carry, read only for naming it. */
type VersionData = { text?: string; name?: string; layer?: string; n?: number; title?: string } | null;

function firmListLabel(s: State, id: string, data: VersionData): string {
  const list = s.firmList[id] ?? data;
  return list?.layer === 'broad' || !list?.name ? 'The general list' : `The ${list.name} list`;
}

/** Name a saved record, falling back to a readable alternative when it is in a clash. */
export function recordLabel(s: State, kind: RecordKind, id: string, versions?: RecordConflict['versions']): string {
  const data = versions ? firstReadableVersionData(versions) as VersionData : null;
  if (kind === 'familyLink') return 'This document family link';
  if (kind === 'firmList') return firmListLabel(s, id, data);
  if (kind === 'question') return `Q${s.questions[id]?.n ?? data?.n ?? ''}`;
  if (kind === 'finding') {
    const title = s.findings[id]?.title ?? data?.title;
    return `${title ? `The finding “${title}”` : 'This finding'} (${id})`;
  }
  if (kind === 'item') {
    const text = s.items[id]?.text ?? data?.text;
    return `${text ? `The checklist item “${text}”` : 'This checklist item'} (${id})`;
  }
  return s.deals[id]?.name ?? data?.name ?? 'This deal';
}

export function conflictLabel(s: State, conflict: RecordConflict): string {
  return recordLabel(s, conflict.kind, conflict.id, conflict.versions);
}
