import { loggedResponse } from '../domain/importExport';
import { findingText } from '../domain/cite';
import type { Finding, Question } from '../domain/model';
import { fmtDateTime, formatDateTime } from '../domain/dateTime';
import { sameContent } from '../domain/versions';
import { issuesListTitle } from './issuesList';
import { removable } from './commands/issuesList';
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
  // A list is its file. A revised list saved under the same name is a separate import.
  const names = new Map<string, string>();
  for (const finding of Object.values(state.findings)) {
    if (finding.dealId !== dealId) continue;
    for (const mark of finding.onLists ?? []) {
      if (!names.has(mark.doc)) names.set(mark.doc, mark.list);
    }
  }
  return [...names].map(([doc, list]) => ({ doc, list, ...removable(state, dealId, doc) }))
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
    return question?.response === undefined ? '' : loggedResponse(question);
  }
  const finding = row.snapshot as Finding | undefined;
  return finding ? findingText(finding, (finding.body ?? []).join('\n\n')) : '';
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

/** Distinguish revisions by import time and number those with the same displayed name and time. */
export function deletedIssuesLists(state: ListsState, dealId: string) {
  const lists = removableIssuesLists(state, dealId);
  return lists.map((list) => {
    const title = issuesListTitle(list.list);
    const twins = lists.filter((other) => other !== list && issuesListTitle(other.list) === title);
    const minute = fmtDateTime(list.at);
    const seconds = twins.some((other) => other.at && fmtDateTime(other.at) === minute);
    const when = formatDateTime(list.at, seconds);
    const tied = lists.filter((other) => other.list === list.list && formatDateTime(other.at, seconds) === when);
    const revision = tied.length > 1 ? tied.indexOf(list) + 1 : undefined;
    return { ...list, title, twin: twins.length > 0, when, revision };
  });
}
