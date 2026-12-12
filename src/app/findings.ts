/** Orchestration: reassess one finding, with a visible in-progress mark. All record changes go through commands. */
import type { Store } from './store';
import type { State } from './state';
import { CitedBody, plainCited } from '../domain/citedValue';
import { canonical } from '../domain/versions';
import type { AuditEntry, Finding } from '../domain/model';
import { Reassess } from './commands/findings';
import { LISTED } from './commands/issuesList';

const HISTORY_KINDS = ['edited', 'status', 'response', 'responseWithdrawn', 'document', 'reassessed', 'note'] as const;
type FindingHistoryEvent = AuditEntry & { kind: (typeof HISTORY_KINDS)[number] };

function visibleInHistory(entry: AuditEntry): entry is FindingHistoryEvent {
  return HISTORY_KINDS.some((kind) => kind === entry.kind) && entry.text !== LISTED;
}

function plainDetail(value: unknown): unknown {
  const parsed = CitedBody.safeParse(value);
  return parsed.success ? parsed.data.map(plainCited) : value;
}

/** Keep unrecognized historical values visible without treating any of their pieces as citations. */
function previousDetailText(value: unknown): string {
  const parsed = CitedBody.safeParse(value);
  if (parsed.success) return parsed.data.map(plainCited).join(' ');
  return typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
}

/** Historical atoms are omitted from display without consulting the current finding's sources. */
export function findingAuditText(entry: AuditEntry): AuditEntry {
  const detailChanged = entry.kind === 'reassessed' || (entry.kind === 'edited' && entry.field === 'body');
  if (!detailChanged) return entry;
  return { ...entry, from: plainDetail(entry.from), to: plainDetail(entry.to) };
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
  const last = status || newest;
  const review = previous && standing.find((entry) => entry.kind === 'unreviewed' && entry.opId === previous.opId);
  return {
    last: last && findingAuditText(last),
    closedBy: closing?.actor.split(' · ')[0] ?? '',
    previous: previous && { at: previous.at, text: previousDetailText(previous.from) },
    previousReview: (review?.from as Finding['reviewed'] | undefined) ?? null,
  };
}

/** Compare recognized detail in canonical form and unrecognized detail as stored. */
function comparableDetail(value: unknown): string | undefined {
  const parsed = CitedBody.safeParse(value);
  return JSON.stringify(canonical(parsed.success ? parsed.data : value));
}

/** The latest reassessment that replaced the detail (the “Previous version” decision). */
export function previousVersion<A extends { kind: string; from?: unknown; to?: unknown }>(
  standing: readonly A[],
): A | undefined {
  return [...standing].reverse().find((entry) =>
    entry.kind === 'reassessed' && comparableDetail(entry.from) !== comparableDetail(entry.to));
}

export async function reassess(store: Store, dealId: string, findingId: string) {
  if (store.get().activity.reassessing.includes(findingId)) return;
  store.activity((activity) => ({ reassessing: [...activity.reassessing, findingId] }));
  try {
    const r = await store.dispatch(Reassess, { dealId, findingId }, { idempotencyKey: 'reassess-' + findingId });
    if (r.ok) await store.settled(r.value.opId);
    return r;
  } finally { store.activity((ui) => ({ reassessing: ui.reassessing.filter((x) => x !== findingId) })); }
}
