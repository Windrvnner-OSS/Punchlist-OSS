/** The Findings list as data: the rows a filter lists in the screen's order, their marks, and the status counts. */
import type { Finding } from '../domain/model';
import { queueTextMatcher } from '../domain/suggest';
import { findingListed, groupedFindings, type State } from './state';

type FindingFilterState = State['ui']['findingFilter'];

export interface FindingFilter {
  status?: FindingFilterState['status'];
  workstream?: string;
  reviewed?: 'yes' | 'no';
  queueText?: string;
}

/** What the Findings list marks on a row: how many versions it has (0 unless two PCs each changed it). */
export type FindingRow = Finding & { marks: { versions: number } };

export interface FindingStatusCounts {
  all: number;
  open: number;
  reassess: number;
  closed: number;
}

function statusCounts(findings: Finding[]): FindingStatusCounts {
  const counts = { all: findings.length, open: 0, reassess: 0, closed: 0 };
  for (const finding of findings) {
    counts[finding.status]++;
    if (finding.status === 'open' && finding.updated) counts.reassess++;
  }
  return counts;
}

/** The rows the filter lists, grouped by workstream with those to update first, and the deal's counts (the tabs'). */
export function findingRows(state: State, dealId: string, filter: FindingFilter) {
  const { workstream = '', reviewed = '', status = 'all', queueText } = filter;
  const matchesQueue = queueTextMatcher(queueText);
  const apart = groupedFindings(state, dealId).findings.filter((finding) => (
    findingListed(state, finding, { status: 'all', workstream, reviewed }) && matchesQueue(finding.title)
  ));
  const rows = apart
    .filter((finding) => findingListed(state, finding, { status, workstream: '', reviewed: '' }))
    .map((finding): FindingRow => ({
      ...finding,
      marks: { versions: state.conflicts[finding.id]?.versions.length ?? 0 },
    }));
  return { rows, counts: statusCounts(groupedFindings(state, dealId).findings) };
}
