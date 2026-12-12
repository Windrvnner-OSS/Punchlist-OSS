import { plainCited } from '../domain/citedValue';
import type { Finding, Question } from '../domain/model';
import { formatDateTime } from '../domain/dateTime';
import { sameContent } from '../domain/versions';
import { issuesListTitle } from './issuesList';
import { removableByDocument } from './commands/issuesList';
import type { DeletedCopy, ShownNote } from './commands/keptVersions';
import type { State } from './state';

type DeletedState = Pick<State, 'tombstones'> & Partial<Pick<State, 'conflicts' | 'questions' | 'findings'>>;
type DeletedKind = 'finding' | 'question';

/** A plain deletion note is stale if its record is live and not in conflict. */
export function visibleDeletedNotes(state: DeletedState, dealId: string, kind?: DeletedKind): ShownNote[] {
  return Object.values(state.tombstones).filter((note) => {
    if (note.dealId !== dealId || (note.kind !== 'finding' && note.kind !== 'question')) return false;
    if (kind && note.kind !== kind) return false;
    // During a conflict the live bucket holds a readable alternative, not a restored record (#1928).
    if (state.conflicts?.[(note as ShownNote).of ?? note.id]) return true;
    return !(note.kind === 'question' ? state.questions?.[note.id] : state.findings?.[note.id]);
  }).sort((a, b) => b.at.localeCompare(a.at));
}

type ListsState = Pick<State, 'findings' | 'questions'> & Partial<Pick<State, 'threads'>>;

function removableLists(state: ListsState, dealId: string) {
  return [...removableByDocument(state, dealId)].map(([doc, parts]) => ({ doc, ...parts }))
    .filter(({ made, joined }) => made.length > 0 || joined.length > 0)
    .sort((a, b) => a.list.localeCompare(b.list) || a.at.localeCompare(b.at) || a.doc.localeCompare(b.doc));
}

let listsMemo: (ListsState & { dealId: string; lists: ReturnType<typeof removableLists> }) | undefined;
export function removableIssuesLists(state: ListsState, dealId: string) {
  const { findings, questions, threads } = state;
  const memo = listsMemo;
  if (memo?.dealId === dealId && memo.findings === findings && memo.questions === questions
    && memo.threads === threads) return memo.lists;
  const lists = removableLists(state, dealId);
  listsMemo = { findings, questions, threads, dealId, lists };
  return lists;
}


export interface DeletedRow {
  key: string;
  t: ShownNote;
  copy?: DeletedCopy;
  snapshot: unknown;
  at: string;
  actor: string;
  from?: string;
}

/** The response or detail shown to distinguish versions of a deleted record. */
export function deletedVersionText(row: DeletedRow): string {
  if (row.t.kind === 'question') {
    const question = row.snapshot as Question | undefined;
    return plainCited(question?.response);
  }
  const finding = row.snapshot as Finding | undefined;
  return finding ? (finding.body ?? []).map(plainCited).join('\n\n') : '';
}

/** Only an actual competing snapshot can make an individual Deleted row redundant (#1928). */
function duplicatesConflict(row: DeletedRow, conflicts?: State['conflicts']): boolean {
  const versions = conflicts?.[row.t.of ?? row.t.id]?.versions;
  return versions?.some(({ data, raw, deleted, held }) =>
    [data, raw, deleted ? held : undefined].some((snapshot) => snapshot != null && sameContent(snapshot, row.snapshot))
  ) ?? false;
}

export function deletedRows(notes: ShownNote[], conflicts?: State['conflicts']): DeletedRow[] {
  return notes.flatMap((note) => [
    { key: note.id, t: note, snapshot: note.snapshot, at: note.at, actor: note.actor, from: note.from },
    ...(note.copies ?? []).map((copy) => ({
      key: `${note.id}@${copy.ver}`, t: note, copy, snapshot: copy.snapshot,
      at: copy.at, actor: copy.actor, from: copy.from,
    })),
  ]).filter((row) => !duplicatesConflict(row, conflicts)).sort((a, b) => b.at.localeCompare(a.at));
}

function countList<K>(counts: Map<K, number>, key: K) {
  const count = (counts.get(key) ?? 0) + 1;
  counts.set(key, count);
  return count;
}

/** Distinguish revisions by import time and number those with the same displayed name and time. */
export function deletedIssuesLists(state: ListsState, dealId: string) {
  const titles = new Map<string, number>();
  const minutesByTitle = new Map<string, number>();
  const minutesByName = new Map<string, number>();
  const secondsByName = new Map<string, number>();
  const entries = removableIssuesLists(state, dealId).map((list) => {
    const title = issuesListTitle(list.list);
    const minute = formatDateTime(list.at);
    const second = formatDateTime(list.at, true);
    const titleMinute = JSON.stringify([title, minute]);
    const minuteKey = JSON.stringify([list.list, minute]);
    const secondKey = JSON.stringify([list.list, second]);
    countList(titles, title);
    if (list.at) countList(minutesByTitle, titleMinute);
    // Revisions tie on the saved list name and time at the displayed precision.
    const minutePosition = countList(minutesByName, minuteKey);
    const secondPosition = countList(secondsByName, secondKey);
    return { list, title, minute, second, titleMinute, minuteKey, secondKey, minutePosition, secondPosition };
  });
  return entries.map((entry) => {
    const { list, title, minute, second, titleMinute, minuteKey, secondKey, minutePosition, secondPosition } = entry;
    const seconds = (minutesByTitle.get(titleMinute) ?? 0) > Number(!!list.at);
    const ties = seconds ? secondsByName.get(secondKey)! : minutesByName.get(minuteKey)!;
    const revision = ties > 1 ? (seconds ? secondPosition : minutePosition) : undefined;
    return { ...list, title, twin: titles.get(title)! > 1, when: seconds ? second : minute, revision };
  });
}
