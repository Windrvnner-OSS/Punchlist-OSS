import type { ItemResolution, ResolutionSource } from '../domain/checklist';
import { plainCited } from '../domain/citedValue';
import type { Finding, Question, Tombstone } from '../domain/model';
import { contentMark } from '../domain/versions';
import type { ChecklistRow } from '../ports';
import type { Conflict, State } from './state';

/** #2278: A later check can omit the link while the finding still names the item. */
export function openFindingsByItem(state: Pick<State, 'findings' | 'conflicts'>, dealId: string) {
  const flags = new Map<string, Finding>();
  for (const finding of Object.values(state.findings)) {
    if (finding.dealId !== dealId || !finding.itemId || flags.has(finding.itemId)) continue;
    if (finding.status !== 'closed' || state.conflicts[finding.id]) flags.set(finding.itemId, finding);
  }
  return flags;
}

/**
 * How a checklist item stands (linking design, sections 10 and 12). The backend says what the check came to; for an
 * item whose check raised a finding, the finding as it stands now decides: open, or in two versions, keeps the item
 * Flagged; a closed finding makes it `person`; a deleted finding makes it `gone`. Until the deal records load,
 * or when the finding cannot be found at all, the item stays as the check left it.
 */
export type ItemKind = 'finding' | 'gone' | 'gap' | 'open' | 'person' | 'satisfied';
export interface ItemStanding {
  kind: ItemKind;
  source?: Extract<ItemResolution, { status: 'resolved' }>['source'];
  finding?: Finding;
  /** The finding's versions, when it has more than one. */
  versions?: Conflict;
  /** The deleted finding, which can be restored. */
  gone?: Tombstone;
}
export function itemStanding(
  state: Pick<State, 'items' | 'findings' | 'tombstones' | 'conflicts' | 'dealLoad' | 'questions'>,
  dealId: string, row: ChecklistRow, flags = openFindingsByItem(state, dealId),
): ItemStanding {
  const id = row.result === 'finding' ? row.findingId : undefined;
  const finding = id ? state.findings[id] : undefined;
  // Prefer the check's live finding. Another open finding outranks a closed or deleted one and any mark.
  const flag = flags.get(row.id);
  const flaggedByRow = finding?.status === 'open' || (id && state.conflicts[id]);
  if (flag && !flaggedByRow) {
    return { kind: 'finding', finding: flag, versions: state.conflicts[flag.id] };
  }
  const marked = markStanding(state, dealId, row.id);
  if (row.result !== 'finding') {
    if (marked) return marked;
    return { kind: row.result === 'unsettled' || row.result === 'unchecked' ? 'open' : row.result };
  }
  if (!id || state.dealLoad[dealId] !== 'loaded') return { kind: 'finding', finding };
  if (state.conflicts[id]) return { kind: 'finding', finding, versions: state.conflicts[id] };
  // Only an open or conflicted finding blocks a mark: a closed or deleted finding gives way to the person's mark.
  if (finding?.status === 'closed' && marked) return marked;
  if (finding) return { kind: finding.status === 'closed' ? 'person' : 'finding', finding };
  const gone = state.tombstones[id];
  if (gone?.kind !== 'finding') return { kind: 'finding' };
  return marked ?? { kind: 'gone', gone };
}

type ResponseSource = Extract<ResolutionSource, { kind: 'response' }>;

/** A response source records the response it settled on, as ninja records the command hash of a built output. */
export function responseSource(question: Pick<Question, 'id' | 'response'>): ResponseSource {
  return { kind: 'response', questionId: question.id, response: contentMark(plainCited(question.response)) };
}

/**
 * #2 (linking design, sections 10 and 13): a response source whose question is gone, or whose response was
 * changed or withdrawn since it settled the item, is stale. The mark stays recorded, but it settles nothing
 * until a person or a new judged answer replaces it.
 */
export function staleResponseSource(state: Pick<State, 'questions'>, source: ResolutionSource): boolean {
  if (source.kind !== 'response') return false;
  const question = state.questions[source.questionId];
  return !question || responseSource(question).response !== source.response;
}

/** The standing a person's resolution mark gives an item, if it has one. */
function markStanding(
  state: Pick<State, 'items' | 'conflicts' | 'questions'>, dealId: string, itemId: string,
): ItemStanding | undefined {
  const item = state.items[itemId];
  const mark = item?.dealId === dealId && !state.conflicts[itemId] ? item.resolution : undefined;
  if (mark?.status === 'resolved') {
    if (staleResponseSource(state, mark.source)) return { kind: 'gap' };
    return { kind: 'person', source: mark.source };
  }
  return mark?.status === 'not-resolved' ? { kind: 'gap' } : undefined;
}
