/** Orchestration: reassess one finding, with a visible in-progress mark. All record changes go through commands. */
import type { Store } from './store';
import type { State } from './state';
import { findingCitationScope, textForCitationScope } from '../domain/cite';
import type { AuditEntry, Finding } from '../domain/model';
import { Reassess } from './commands/findings';
import { LISTED } from './commands/issuesList';

const HISTORY_KINDS = ['edited', 'status', 'response', 'responseWithdrawn', 'document', 'reassessed', 'note'] as const;
type FindingHistoryEvent = AuditEntry & { kind: (typeof HISTORY_KINDS)[number] };

function visibleInHistory(entry: AuditEntry): entry is FindingHistoryEvent {
  return HISTORY_KINDS.some((kind) => kind === entry.kind) && entry.text !== LISTED;
}

/** Project detail changes for display without changing the raw history used by Undo. */
export function findingAuditText(entry: AuditEntry, finding: Finding | undefined): AuditEntry {
  if (entry.kind !== 'edited' && entry.kind !== 'reassessed') return entry;
  const { fromCitation, toCitation, ...event } = entry;
  const current = finding && findingCitationScope(finding);
  const detail = (value: unknown, scope = current) => {
    if (!scope) return value;
    if (Array.isArray(value)) return value.map((paragraph) =>
      typeof paragraph === 'string' ? textForCitationScope(paragraph, scope) : paragraph);
    return entry.field === 'body' && typeof value === 'string' ? textForCitationScope(value, scope) : value;
  };
  return {
    ...event,
    ...('from' in entry ? { from: detail(entry.from, fromCitation) } : {}),
    ...('to' in entry ? { to: detail(entry.to, toCitation) } : {}),
  };
}

/** The latest visible event and the last close and previous version that still stand after Undo. */
export function findingHistory(state: Pick<State, 'audit' | 'findings'>, findingId: string) {
  const audit = state.audit[findingId] ?? [];
  const undone = new Set(audit.map((entry) => entry.undoes).filter(Boolean));
  const standing = audit.filter((entry) => !undone.has(entry.opId));
  const newestFirst = [...standing].reverse();
  const closing = newestFirst.find((entry) => entry.kind === 'status' && entry.to === 'closed' && !entry.undoes);
  const newest = newestFirst.find(visibleInHistory);
  // A note from a status change goes with that change. A note on its own is an event.
  const status = newest?.kind === 'note' && standing.find((entry): entry is FindingHistoryEvent =>
    entry.kind === 'status' && entry.opId === newest.opId);
  const previous = previousVersion(standing);
  const finding = state.findings[findingId];
  const shownPrevious = previous && findingAuditText(previous, finding);
  const last = status || newest;
  const review = previous && standing.find((entry) => entry.kind === 'unreviewed' && entry.opId === previous.opId);
  return {
    last: last && findingAuditText(last, finding),
    closedBy: closing?.actor.split(' · ')[0] ?? '',
    previous: shownPrevious && { at: shownPrevious.at, text: (shownPrevious.from as string[]).join(' ') },
    previousReview: (review?.from as Finding['reviewed'] | undefined) ?? null,
  };
}

/**
 * The update whose earlier words show under "Previous version": the latest one that replaced the words. An update that left
 * them as they were is still in the history, but has no earlier version to show (decisions: "An update that replaces the words
 * … keeps the earlier text under 'Previous version'").
 */
export function previousVersion<A extends { kind: string; from?: unknown; to?: unknown }>(standing: readonly A[]): A | undefined {
  return [...standing].reverse().find((a) => a.kind === 'reassessed' && Array.isArray(a.from) && JSON.stringify(a.from) !== JSON.stringify(a.to));
}

export async function reassess(store: Store, dealId: string, findingId: string) {
  if (store.get().ui.reassessing.includes(findingId)) return;
  store.activity((ui) => ({ reassessing: [...ui.reassessing, findingId] }));
  try {
    const r = await store.dispatch(Reassess, { dealId, findingId }, { idempotencyKey: 'reassess-' + findingId });
    if (r.ok) await store.settled(r.value.opId);
    return r;
  } finally { store.activity((ui) => ({ reassessing: ui.reassessing.filter((x) => x !== findingId) })); }
}
