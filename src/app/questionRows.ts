/** The Q&A list as data: the rows a filter lists, each with the marks the screen showed, and the status counts. */
import type { Question } from '../domain/model';
import { namesMatch } from '../domain/names';
import { dealQuestions, qaChanged, qaListed, qaVersions, sharedNumbers, type State } from './state';

type QaStatus = State['ui']['qaFilter']['status'];

export interface QuestionFilter {
  status?: QaStatus;
  workstream?: string;
  text?: string;
  from?: string;
}

/** What the Q&A list marks on a row: fields changed by the log, two versions, a number held twice. */
export interface QuestionMarks {
  changed: string[];
  versions: string;
  sameNumber: boolean;
}

export type QuestionRow = Question & { marks: QuestionMarks };

export interface QaStatusCounts {
  all: number;
  open: number;
  answered: number;
  closed: number;
  changed: number;
  versions: number;
}

/** How many of `rows` each Q&A status tab lists: saved statuses, and those changed by the log or in two versions. */
export function qaStatusCounts(state: State, rows: Question[]): QaStatusCounts {
  const counts = { all: rows.length, open: 0, answered: 0, closed: 0, changed: 0, versions: 0 };
  for (const question of rows) {
    counts[question.status]++;
    if (qaChanged(state, question).length) counts.changed++;
    if (qaVersions(state, question)) counts.versions++;
  }
  return counts;
}

/** The deal's questions under every part of the filter but its status (`from` follows the app's name rule, #262). */
function listedApartFromStatus(state: State, dealId: string, filter: QuestionFilter): Question[] {
  const { workstream = '', text = '', from } = filter;
  return dealQuestions(state, dealId).filter((question) => (
    qaListed(state, question, { status: 'all', workstream, text })
    && (!from || namesMatch(question.askedBy, from))
  ));
}

/** The rows the filter lists, in the Q&A list's order, and the deal's status counts (the tabs', whatever the filter). */
export function questionRows(state: State, dealId: string, filter: QuestionFilter) {
  const apart = listedApartFromStatus(state, dealId, filter);
  const status = filter.status ?? 'all';
  const shared = sharedNumbers(state, dealId);
  const rows = apart
    .filter((question) => qaListed(state, question, { status, workstream: '', text: '' }))
    .map((question): QuestionRow => ({
      ...question,
      marks: {
        changed: qaChanged(state, question),
        versions: qaVersions(state, question),
        sameNumber: shared.has(question.n),
      },
    }));
  return { rows, counts: qaStatusCounts(state, dealQuestions(state, dealId)) };
}
