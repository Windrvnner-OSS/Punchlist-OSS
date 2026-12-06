/** The Findings list as data: the rows a filter lists in finding order, their marks, and the status counts. */
import type { Finding } from '../domain/model';
import { askedLinks, type AskedQuestion } from './asking';
import { findingItem, findingListed, groupedFindings, type State } from './state';

type FindingFilterState = State['ui']['findingFilter'];

export interface FindingFilter {
  status?: FindingFilterState['status'];
  workstream?: string;
  reviewed?: 'yes' | 'no';
}

/** What the Findings list marks on a row: how many versions it has (0 unless two PCs each changed it). */
export type FindingRow = Finding & { asked: AskedQuestion[]; marks: { versions: number } };

export function findingWithAsked(state: State, finding: Finding, asked = askedLinks(state, finding.dealId)) {
  const itemId = finding.itemId ?? findingItem(state, finding)?.id;
  return { ...finding, asked: asked(itemId, finding.id) };
}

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

/** Filtered findings by workstream, with updates first, and the deal's status counts. */
export function findingRows(state: State, dealId: string, filter: FindingFilter) {
  const { workstream = '', reviewed = '', status = 'all' } = filter;
  const apart = groupedFindings(state, dealId).findings.filter((finding) => (
    findingListed(state, finding, { status: 'all', workstream, reviewed })
  ));
  const asked = askedLinks(state, dealId);
  const rows = apart
    .filter((finding) => findingListed(state, finding, { status, workstream: '', reviewed: '' }))
    .map((finding): FindingRow => ({
      ...findingWithAsked(state, finding, asked),
      marks: { versions: state.conflicts[finding.id]?.versions.length ?? 0 },
    }));
  return { rows, counts: statusCounts(groupedFindings(state, dealId).findings) };
}
