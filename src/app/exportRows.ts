import { namesMatch } from '../domain/names';
import { dealQuestions, qaListed, type State } from './state';

export type QuestionExportFilter = Partial<State['ui']['qaFilter']> & { from?: string };

export function questionsToExport(state: State, dealId: string, filter: QuestionExportFilter) {
  const { status = 'all', workstream = '', text = '', from } = filter;
  return dealQuestions(state, dealId).filter((row) =>
    qaListed(state, row, { status, workstream, text }) && (from === undefined || namesMatch(row.askedBy, from)));
}
