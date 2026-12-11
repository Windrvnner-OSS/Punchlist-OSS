/** The Q&A list as data: the rows a filter lists, each with its status marks, and the status counts. */
import type { Question } from '../domain/model';
import { nameCanon, namesMatch } from '../domain/names';
import { byName } from '../domain/order';
import {
  dealQuestions, qaChanged, qaListed, qaVersions, qaWorkstreamChoices, sharedNumbers, type QaListStatus, type State,
} from './state';

interface QuestionFilter {
  status?: QaListStatus;
  workstream?: string;
  text?: string;
  from?: string;
}

/**
 * What the Q&A list marks on a row: fields changed by the log, what each held before the log's value replaced it
 * (the app's value, kept aside), two versions, a number held twice.
 */
interface QuestionMarks {
  changed: string[];
  was: Record<string, string>;
  versions: string;
  sameNumber: boolean;
}

type QuestionRow = Question & { marks: QuestionMarks };

interface QaStatusCounts {
  all: number;
  open: number;
  answered: number;
  closed: number;
  changed: number;
  versions: number;
}

/** How many of `rows` each Q&A status tab lists: saved statuses, and those changed by the log or in two versions. */
function qaStatusCounts(state: State, rows: Question[]): QaStatusCounts {
  const counts = { all: rows.length, open: 0, answered: 0, closed: 0, changed: 0, versions: 0 };
  for (const question of rows) {
    counts[question.status]++;
    if (qaChanged(state, question).length) counts.changed++;
    if (qaVersions(state, question)) counts.versions++;
  }
  return counts;
}

/** The deal's questions under every part of the filter but its status (`from` follows the app's name rule, #262). */
function listedApartFromStatus(state: State, questions: Question[], filter: QuestionFilter): Question[] {
  const { workstream = '', text = '', from } = filter;
  return questions.filter((question) => (
    qaListed(state, question, { status: 'all', workstream, text })
    && (!from || namesMatch(question.askedBy, from))
  ));
}

/** What each field the log changed held before, for the fields `qaChanged` marks (#1739). */
function logChangeWas(state: State, question: Question): Record<string, string> {
  const held = state.deals[question.dealId]?.qaLogs[0]?.last?.changed?.[question.id] ?? {};
  return Object.fromEntries(qaChanged(state, question).map((field) => [field, held[field]]));
}

/** Filtered question rows in Q&A order and the deal's status counts. */
function buildQuestionRows(state: State, dealId: string, filter: QuestionFilter) {
  const all = dealQuestions(state, dealId);
  const apart = listedApartFromStatus(state, all, filter);
  const status = filter.status ?? 'all';
  const shared = sharedNumbers(state, dealId, all);
  const rows = apart
    .filter((question) => qaListed(state, question, { status, workstream: '', text: '' }))
    .map((question): QuestionRow => ({
      ...question,
      marks: {
        changed: qaChanged(state, question),
        was: logChangeWas(state, question),
        versions: qaVersions(state, question),
        sameNumber: shared.has(question.n),
      },
    }));
  return { rows, counts: qaStatusCounts(state, all), workstreams: qaWorkstreamChoices(all), askers: askerCounts(rows) };
}

/** How many listed questions each sender asked (the per-firm counts for export), A to Z, by the name rule. */
function askerCounts(rows: Question[]): { name: string; count: number }[] {
  const canon = nameCanon(rows.map(({ askedBy }) => askedBy));
  const counts = new Map<string, number>();
  for (const { askedBy } of rows) counts.set(canon(askedBy), (counts.get(canon(askedBy)) ?? 0) + 1);
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => byName(a.name, b.name));
}

interface RecentQuestionRows {
  key: string;
  conflicts: State['conflicts'];
  deal: State['deals'][string];
  seen: State['prefs']['qaSeen'];
  value: ReturnType<typeof buildQuestionRows>;
}

const recentQuestionRows = new WeakMap<State['questions'], RecentQuestionRows>();

/** Reuse a row projection across pages and unrelated Store updates, never across changes to its inputs. */
export function questionRows(state: State, dealId: string, filter: QuestionFilter) {
  const key = JSON.stringify([dealId, filter.status, filter.workstream, filter.text, filter.from]);
  const recent = recentQuestionRows.get(state.questions);
  const deal = state.deals[dealId];
  const seen = state.prefs.qaSeen;
  if (recent?.key === key && recent.conflicts === state.conflicts && recent.deal === deal && recent.seen === seen) {
    return recent.value;
  }
  const value = buildQuestionRows(state, dealId, filter);
  recentQuestionRows.set(state.questions, { key, conflicts: state.conflicts, deal, seen, value });
  return value;
}
