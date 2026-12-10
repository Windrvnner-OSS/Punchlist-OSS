import type { RecordKind } from '../domain/model';
import { firstReadableVersionData } from '../domain/versions';
import type { RecordConflict, State } from './state';

/** The fields a version of a record may carry, read only for naming it. */
type VersionData = { text?: string; name?: string; layer?: string; n?: number; title?: string } | null;

function firmListLabel(state: State, id: string, data: VersionData): string {
  const list = state.firmList[id] ?? data;
  return list?.layer === 'broad' || !list?.name ? 'The general list' : `The ${list.name} list`;
}

function titledRecordLabel(kind: 'finding' | 'checklist item', title: string | undefined, id: string): string {
  const label = title ? `The ${kind} “${title}”` : `This ${kind}`;
  return `${label} (${id})`;
}

/** Name a record in a refusal, falling back to a readable alternative when it is in a clash. */
export function recordLabel(state: State, kind: RecordKind, id: string, versions?: RecordConflict['versions']): string {
  const data = versions ? firstReadableVersionData(versions) as VersionData : null;
  if (kind === 'familyLink') return 'This document family link';
  if (kind === 'firmList') return firmListLabel(state, id, data);
  if (kind === 'question') return `Q${state.questions[id]?.n ?? data?.n ?? ''}`;
  if (kind === 'finding') {
    return titledRecordLabel('finding', state.findings[id]?.title ?? data?.title, id);
  }
  if (kind === 'item') {
    return titledRecordLabel('checklist item', state.items[id]?.text ?? data?.text, id);
  }
  return state.deals[id]?.name ?? data?.name ?? 'This deal';
}

export function conflictLabel(state: State, conflict: RecordConflict): string {
  return recordLabel(state, conflict.kind, conflict.id, conflict.versions);
}
