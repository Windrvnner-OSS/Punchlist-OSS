import { readDocumentAccess } from './documentAccess';
import type { AiDocs, ChecklistItem } from './ai';
import type { Checked, Seen } from './ownReads';

const AWAY = 'The documents chosen for it could not be opened on this PC.';
const GROUP_AWAY = 'The documents chosen for this group could not be opened on this PC.';
type Documents = Pick<AiDocs, 'records' | 'away' | 'shut'>;

export const isAway = (why: string | undefined) => !!why && (
  [AWAY, GROUP_AWAY].some((reason) => why.startsWith(reason.slice(0, -1)))
  || /^The folders? .+ could not be opened on this PC\.$/.test(why)
);

function namesOf(all: string[]): string {
  const shown = all.slice(0, 3);
  const more = all.length - shown.length;
  if (more) return `${shown.join(', ')} and ${more} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown[0];
}

/** A closed folder is named instead of its files, with the group's scope where needed (#464). */
export function closedWhy(folders: string[], group = false): string {
  const scope = group ? ' for the documents chosen for this group' : '';
  return `The folder${folders.length === 1 ? '' : 's'} ${namesOf(folders)}${scope} could not be opened on this PC.`;
}

export function awayReason(docs: Documents, dealId: string, missing: string[]): string {
  return reasonFor(docs, dealId, awayIds(docs, dealId, missing), AWAY);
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

function reasonFor(docs: Documents, dealId: string, ids: string[], reason: string): string {
  if (!ids.length) return reason;
  const shut = closedDocuments(docs, dealId, ids);
  const folders = [...new Set(shut.values())].filter(Boolean);
  if (folders.length && shut.size === ids.length) return closedWhy(folders, reason === GROUP_AWAY);
  const names = new Map(docs.records(dealId).map((record) => [record.docId, record.name]));
  const all = [...new Set(ids.map((id) => names.get(id) ?? '').filter(Boolean))];
  return all.length ? `${reason.slice(0, -1)}: ${namesOf(all)}.` : reason;
}

// A shared call reaches no verdict on partial evidence. Its caller can split by known ownership (#464).
export function heldCheckGroup(
  items: ChecklistItem[], dealId: string, missing: string[], docs: Documents,
): NonNullable<Checked> {
  const away = awayIds(docs, dealId, missing);
  const why = reasonFor(docs, dealId, away, GROUP_AWAY);
  const held = new Map<string, Seen>(items.map((item) => [item.id, { kind: 'weak', why, reason: why }]));
  return Object.assign(held, { away });
}
