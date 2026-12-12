import { readDocumentAccess } from './documentAccess';
import type { AiDocs } from './ai';

const AWAY = 'The documents chosen for it could not be opened on this PC.';
type Documents = Pick<AiDocs, 'records' | 'away' | 'shut'>;

function namesOf(all: string[]): string {
  const shown = all.slice(0, 3);
  const more = all.length - shown.length;
  if (more) return `${shown.join(', ')} and ${more} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown[0];
}

/** A closed folder is named instead of its files (#464). */
export function closedWhy(folders: string[]): string {
  return `The folder${folders.length === 1 ? '' : 's'} ${namesOf(folders)} could not be opened on this PC.`;
}

export function awayReason(docs: Documents, dealId: string, missing: string[]): string {
  return reasonFor(docs, dealId, awayIds(docs, dealId, missing));
}

export function awayDocuments(docs: Pick<Documents, 'away'>, dealId: string, ids: string[]): string[] {
  if (!ids.length || !docs.away) return [];
  return readDocumentAccess('Reading document availability', () => docs.away!(dealId, ids));
}

export function closedDocuments(docs: Pick<Documents, 'shut'>, dealId: string, ids: string[]): Map<string, string> {
  if (!ids.length || !docs.shut) return new Map();
  return readDocumentAccess('Reading closed folders', () => docs.shut!(dealId, ids));
}

function awayIds(docs: Documents, dealId: string, missing: string[]): string[] {
  return [...new Set(awayDocuments(docs, dealId, [...new Set(missing)]))];
}

function reasonFor(docs: Documents, dealId: string, ids: string[]): string {
  if (!ids.length) return AWAY;
  const shut = closedDocuments(docs, dealId, ids);
  const folders = [...new Set(shut.values())].filter(Boolean);
  if (folders.length && shut.size === ids.length) return closedWhy(folders);
  const names = new Map(docs.records(dealId).map((record) => [record.docId, record.name]));
  const all = [...new Set(ids.map((id) => names.get(id) ?? '').filter(Boolean))];
  return all.length ? `${AWAY.slice(0, -1)}: ${namesOf(all)}.` : AWAY;
}
