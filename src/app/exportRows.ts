import { namesMatch } from '../domain/names';
import { dealQuestions, findingListed, listedFindings, qaListed, type State } from './state';

export type QuestionExportFilter = Partial<State['ui']['qaFilter']> & { from?: string };
export type FindingRowsFilter = Partial<Omit<State['ui']['findingFilter'], 'reviewed'>> & { reviewed?: 'yes' | 'no' };

export function questionsToExport(state: State, dealId: string, filter: QuestionExportFilter) {
  const { status = 'all', workstream = '', text = '', from } = filter;
  return dealQuestions(state, dealId).filter((row) =>
    qaListed(state, row, { status, workstream, text }) && (from === undefined || namesMatch(row.askedBy, from)));
}

export function findingsToExport(state: State, dealId: string, filter: FindingRowsFilter) {
  const { status = 'all', workstream = '', reviewed = '' } = filter;
  return listedFindings(state, dealId).filter((row) => findingListed(state, row, { status, workstream, reviewed }));
}
