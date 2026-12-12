/** The Findings list as data: the rows a filter lists in finding order, their marks, and the status counts. */
import type { Finding } from '../domain/model';
import { askedLinks, type AskedQuestion } from './asking';
import { findingItem, findingListed, groupFindings, type State } from './state';
import { tallyFindings } from './dealCounts';
import { paged } from './actions/reads';

type FindingFilterState = State['ui']['findingFilter'];

interface FindingFilter {
  status?: FindingFilterState['status'];
  workstream?: string;
  reviewed?: 'yes' | 'no';
}

/** What the Findings list marks on a row: how many versions it has (0 unless two PCs each changed it). */
type FindingRow = Finding & { asked: AskedQuestion[]; marks: { versions: number } };

export function findingWithAsked(state: State, finding: Finding, asked = askedLinks(state, finding.dealId)) {
  const itemId = finding.itemId ?? findingItem(state, finding)?.id;
  return { ...finding, asked: asked(itemId, finding.id) };
}

/** The first check row naming a finding supplies the reverse link. */
function reverseLinks(rows: State['checklists'][string]) {
  const links = new Map<string, string>();
  if (Array.isArray(rows)) {
    for (const row of rows) {
      const { findingId } = row;
      if (findingId && !links.has(findingId)) links.set(findingId, row.id);
    }
  }
  return links;
}

/** Filter the ordered list, then add links and marks to the requested page. */
export function findingPage(state: State, dealId: string, findings: Finding[], filter: FindingFilter, page?: number) {
  const { workstream = '', reviewed = '', status = 'all' } = filter;
  const ordered = groupFindings(findings).findings;
  const matching = ordered.filter((finding) => findingListed(state, finding, { status, workstream, reviewed }));
  const shown = paged(matching, page);
  const { total: all, ...counts } = tallyFindings(findings);
  const links = reverseLinks(state.checklists[dealId]);
  const asked = askedLinks(state, dealId);
  const items = shown.items.map((finding): FindingRow => ({
    ...finding,
    asked: asked(finding.itemId ?? links.get(finding.id), finding.id),
    marks: { versions: state.conflicts[finding.id]?.versions.length ?? 0 },
  }));
  return { ...shown, items, counts: { all, ...counts } };
}
