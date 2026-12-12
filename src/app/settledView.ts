import { settledQuestions, type State } from './state';

export const settledChecklistAvailable = (state: Pick<State, 'checklists'>, dealId: string) =>
  Array.isArray(state.checklists[dealId]);

/** What a checklist that could not be read says: the failed read's own text, else this lead-in (#1645). */
const UNREAD_CHECKLIST = 'Couldn’t load the checklist';

export const unreadChecklist = (state: Pick<State, 'checklistFailures'>, dealId: string) =>
  state.checklistFailures[dealId] ?? UNREAD_CHECKLIST;

export const settledQuestionIds = (state: State, dealId: string) =>
  new Set(settledQuestions(state, dealId).close.map(({ q }) => q.id));
