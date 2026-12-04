import type { Store } from './store';
import type { Question, QuestionStatus } from '../domain/model';
import { workstreamChoices } from '../domain/order';
import { wordStartMatcher } from '../domain/words';
import type { Scope } from './conversations';
import { qaPanelView } from './qaPanelWorkflow';
import { eligibleForDraft, hasLogVersion } from './drafting';
import {
  dealQuestions, findingListed, listedFindings, qaChanged, qaListed, qaVersions, qaWorkstreamChoices,
  type Conflict, type State,
} from './state';
export { hasLogVersion } from './drafting';

type QaFilter = State['ui']['qaFilter'];
type StatusChoice = { status: QaFilter['status']; count: number | null };
const STATUS_ORDER: QuestionStatus[] = ['open', 'answered', 'closed'];

function statusChoices(state: State, rows: Question[], active: QaFilter['status']): StatusChoice[] {
  const counts = { open: 0, answered: 0, closed: 0, changed: 0, versions: 0 };
  for (const question of rows) {
    counts[question.status]++;
    if (qaChanged(state, question).length) counts.changed++;
    if (qaVersions(state, question)) counts.versions++;
  }
  const choices: StatusChoice[] = STATUS_ORDER.map((status) => ({ status, count: counts[status] }));
  choices.push({ status: 'all', count: null });
  for (const status of ['changed', 'versions'] as const) {
    if (counts[status] || active === status) choices.push({ status, count: counts[status] });
  }
  return choices;
}

/** The open question keeps its place when a table filter would otherwise hide it. */
export function qaPageView(state: State, dealId: string, hasHeldResponse: (question: Question) => boolean) {
  const rows = dealQuestions(state, dealId);
  const { qaFilter, selectedQuestion } = state.ui;
  const selected = rows.find((question) => question.id === selectedQuestion);
  const outsideFilter = selected && !qaListed(state, selected, qaFilter) ? selected.id : undefined;
  const list = rows.filter((question) => question.id === outsideFilter || qaListed(state, question, qaFilter));
  const shown = state.dealLoad[dealId] === 'loaded' ? selected ?? null : null;
  return {
    list,
    outsideFilter,
    selected: shown,
    panel: qaPanelView(state, shown, list),
    hasQuestions: rows.length > 0,
    // Status is shown for a row in two versions even if every row has the same saved status.
    oneStatus: list.length > 0
      && list.every((question) => question.status === list[0].status && !qaVersions(state, question)),
    statuses: statusChoices(state, rows, qaFilter.status),
    workstreams: qaWorkstreamChoices(rows),
    draftable: rows.filter((question) => eligibleForDraft(question) && !hasHeldResponse(question)).length,
    showResolve: qaFilter.status === 'versions' && rows.some((question) => hasLogVersion(state, question)),
  };
}

export function qaRowMark(state: State, question: Question, shared: Set<number>, outsideFilter?: string) {
  const versions = qaVersions(state, question);
  if (versions) return `${versions}: open it to choose one`;
  if (shared.has(question.n)) return 'Same number';
  return question.id === outsideFilter ? 'Outside this filter' : '';
}

export function qaRowDraft(question: Question, responseHidden: boolean) {
  const found = question.draft?.status === 'found' ? question.draft : undefined;
  const beside = !!found && !!question.response.trim();
  const waiting = found && !beside ? found.text : '';
  return { waiting, beside, showRowNote: responseHidden && !!(waiting || beside) };
}

/** Editing a question can keep a workstream named in the imported log. */
export function qaEditorWorkstreams(state: State, dealId: string): string[] {
  return workstreamChoices(dealQuestions(state, dealId).map((question) => question.workstream));
}

/** Only unresolved differences with the log belong to Resolve, in question number order. */
export function inTwoVersions(state: State, dealId: string): Question[] {
  return dealQuestions(state, dealId).filter((question) => hasLogVersion(state, question));
}

/** Fix Resolve's stepper positions when it opens, including an explicitly opened question. */
export function logVersionQueue(state: State, dealId: string, questionId: string): string[] {
  const ids = inTwoVersions(state, dealId).map((question) => question.id);
  return ids.includes(questionId) ? ids : [questionId, ...ids];
}

/** Advance in the original queue, skipping any question whose log differences have since been settled. */
export function nextLogVersion(state: State, queue: string[], at: number): string | undefined {
  const stillOpen = (id: string) => hasLogVersion(state, state.questions[id]);
  return queue.slice(at + 1).find(stillOpen) ?? queue.slice(0, at).find(stillOpen);
}

/** Each record kind keeps its page order in the two-PC versions stepper. */
export function twoVersionsQueue(state: State, conflict: Conflict): Conflict[] {
  if (conflict.kind === 'question') {
    return dealQuestions(state, conflict.dealId)
      .filter((question) => state.conflicts[question.id]).map((question) => state.conflicts[question.id]);
  }
  if (conflict.kind === 'finding') {
    return listedFindings(state, conflict.dealId)
      .filter((finding) => state.conflicts[finding.id]).map((finding) => state.conflicts[finding.id]);
  }
  return [];
}

export type QueueScope = Extract<Scope, { kind: 'finding' | 'question' }>;
/** One item in the queue: `num` is the question's number (empty for a finding); `done` is no longer open. */
export type QueueItem = { id: string; num: string; title: string; done: boolean };

/** The strip uses the page filters except for the Q&A text filter and keeps the open item in the unsearched queue. */
function queueItems(state: State, scope: QueueScope): QueueItem[] {
  if (scope.kind === 'question') {
    const filter = { ...state.ui.qaFilter, text: '' };
    return dealQuestions(state, scope.dealId)
      .filter((question) => question.id === scope.questionId || qaListed(state, question, filter))
      .map((question) => ({
        id: question.id, num: `Q${question.n}`, title: question.text, done: question.status !== 'open',
      }));
  }
  return listedFindings(state, scope.dealId)
    .filter((finding) => finding.id === scope.findingId || findingListed(state, finding, state.ui.findingFilter))
    .map((finding) => ({ id: finding.id, num: '', title: finding.title, done: finding.status === 'closed' }));
}

export function queueView(state: State, scope: QueueScope) {
  const items = queueItems(state, scope);
  const currentId = scope.kind === 'question' ? scope.questionId : scope.findingId;
  const matches = wordStartMatcher(state.ui.queueSearch);
  // "Q12" and "12" both find Q12.
  const shown = items.filter((item) => matches(`${item.num} ${item.num.slice(1)} ${item.title}`));
  const position = items.findIndex((item) => item.id === currentId);
  const searchPosition = shown.findIndex((item) => item.id === currentId);
  // When the search finds nothing, the arrows still step through the whole queue.
  const candidates = shown.length ? shown : items;
  const at = shown.length ? searchPosition : position;
  const step = (by: number) => candidates[at < 0 ? 0 : (at + by + candidates.length) % candidates.length]?.id;
  return { shown, total: items.length, position, searchPosition, previousId: step(-1), nextId: step(1) };
}

export function openQuestionFor(state: State, dealId: string) {
  if (state.ui.selectedQuestion) return null;
  const saved = state.prefs.qaOpen[dealId];
  return saved && state.questions[saved]?.dealId === dealId ? saved : null;
}

export function keepOpenQuestion(store: Store, dealId: string, questionId: string | null) {
  if ((store.get().prefs.qaOpen[dealId] ?? null) === questionId) return;
  store.setPrefs(({ qaOpen }) => {
    const next = { ...qaOpen };
    if (questionId) next[dealId] = questionId;
    else delete next[dealId];
    return { qaOpen: next };
  });
}

/** Where each field the Q&A log holds shows in a row: its column's class. A field with no column marks the question. */
const COLUMN: Record<string, string> = {
  priority: 'pr', askedBy: 'by', text: 'q', response: 'rs', respondedBy: 'rby', responded: 'rdt', status: 'stc',
};
const FIELD_NAME: Record<string, string> = {
  text: 'Question', askedBy: 'Submitted by', received: 'Received', workstream: 'Workstream', priority: 'Priority',
  status: 'Status', response: 'Response', respondedBy: 'Responded by', responded: 'Response date',
};
const WAS_LENGTH = 80;

/** What a changed cell held before, on one line, shortened to a line for the tooltip. */
function wasLine(value: string): string {
  const line = value.replace(/\s+/g, ' ').trim();
  if (line.length > WAS_LENGTH) return `${line.slice(0, WAS_LENGTH - 1)}…`;
  return line || '(blank)';
}

export type ChangedCell = { names: string; was: string[] };

/**
 * The log changes a row shows, by the column that shows them. A field whose column is not showing marks the
 * question cell. `shown` says whether a column is on; `was` holds what each changed field held before.
 */
export function changedColumnCells(
  changed: string[], was: Record<string, string>, shown: (column: string) => boolean | undefined,
): Map<string, ChangedCell> {
  const cells = new Map<string, ChangedCell>();
  const names = new Map<string, string[]>();
  for (const field of changed) {
    const own = COLUMN[field];
    const column = own && shown(own) ? own : 'q';
    const cell = cells.get(column) ?? { names: '', was: [] };
    names.set(column, [...(names.get(column) ?? []), FIELD_NAME[field] ?? field]);
    if (was[field] !== undefined) cell.was.push(wasLine(was[field]));
    cells.set(column, cell);
  }
  for (const [column, cell] of cells) cell.names = (names.get(column) ?? []).join(', ');
  return cells;
}

export function visibleQaRows(list: Question[], from: number, to: number) {
  return list.slice(from, to);
}

export function positiveRowHeights(heights: number[]) {
  return heights.filter((height) => height > 0);
}

/** The row the list treats as selected: the open question, else the keyboard's row if listed, else the first. */
export function selectedRowId(list: { id: string }[], selectedId: string | null, cursor: string | null) {
  if (selectedId !== null) return selectedId;
  if (cursor && list.some((row) => row.id === cursor)) return cursor;
  return list[0]?.id ?? null;
}

/** The open question's place in the list, or -1 when none is open or a filter left it out. */
export function selectedRowIndex(list: { id: string }[], selectedId: string | null): number {
  return selectedId !== null ? list.findIndex((row) => row.id === selectedId) : -1;
}

/** How many questions the Undo-import confirmation names before "and N more". */
const KEPT_LISTED = 20;

/** The sentence naming the questions that changed since the import and stay as they are. */
export function undoKeptLine(named: number[]): string {
  const total = named.length.toLocaleString('en-US');
  const subject = `${total} ${named.length === 1 ? 'question changed' : 'questions changed'}`;
  const stays = named.length === 1 ? 'stays as it is' : 'stay as they are';
  const listed = named.slice(0, KEPT_LISTED).map((n) => `Q${n}`).join(', ');
  const more = named.length > KEPT_LISTED ? ` and ${(named.length - KEPT_LISTED).toLocaleString('en-US')} more` : '';
  return `${subject} since and ${stays}: ${listed}${more}.`;
}

type PickChoice = { v: string; off?: boolean };

/** The values a pick list lets a person choose now. */
export function pickableValues(options: PickChoice[]): string[] {
  return options.filter((option) => !option.off).map((option) => option.v);
}

/** Whether a pick list offers this value turned off. */
export function optionOff(options: PickChoice[], value: string): boolean {
  return !!options.find((option) => option.v === value)?.off;
}
