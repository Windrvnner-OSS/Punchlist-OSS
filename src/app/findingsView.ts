import { selectedWorkstream } from '../domain/order';
import type { Finding } from '../domain/model';
import { conflictVersionCount, findingCounts } from './dealCounts';
import { removableIssuesLists, visibleDeletedNotes } from './deletedView';
import { findingListed, groupedFindings, type State } from './state';

type FindingStatus = State['ui']['findingFilter']['status'];

function statusShown(status: FindingStatus, counts: ReturnType<typeof findingCounts>, many: boolean) {
  // An unavailable choice falls back to Open on a short list, so it cannot leave the list empty.
  if (status === 'reassess' && !counts.reassess) return 'open';
  if (status === 'closed' && !many && !counts.closed) return 'open';
  return status;
}

function visibleRows(findings: Finding[], state: Pick<State, 'conflicts'>, head: (finding: Finding) => string) {
  const groups = new Map<string, number>();
  for (const finding of findings) {
    const name = head(finding);
    groups.set(name, (groups.get(name) ?? 0) + 1);
  }
  return findings.map((finding, index) => {
    const name = head(finding);
    const startsGroup = index === 0 || head(findings[index - 1]) !== name;
    return {
      finding,
      heading: startsGroup ? { name, count: groups.get(name)! } : undefined,
      conflictVersions: conflictVersionCount(state, finding.id),
    };
  });
}

export function findingsView(state: State, dealId: string) {
  const { findings: all, head } = groupedFindings(state, dealId);
  const counts = findingCounts(state, dealId);
  const many = counts.total > 8;
  const status = statusShown(state.ui.findingFilter.status, counts, many);
  const workstreams = [...new Set(all.map(head))];
  const workstream = selectedWorkstream(workstreams, state.ui.findingFilter.workstream);
  const filter = { ...state.ui.findingFilter, status, workstream };
  const statusOptions: FindingStatus[] = ['open'];
  if (counts.reassess) statusOptions.push('reassess');
  if (counts.closed || many) statusOptions.push('closed');
  statusOptions.push('all');
  return {
    counts,
    many,
    filter,
    hasExtraFilters: Boolean(filter.workstream || filter.reviewed),
    statusOptions,
    showStatus: many || counts.closed > 0 || counts.reassess > 0 || status !== 'open',
    workstreams,
    rows: visibleRows(all.filter((finding) => findingListed(state, finding, filter)), state, head),
    restorable: visibleDeletedNotes(state, dealId, 'finding').length > 0
      || removableIssuesLists(state, dealId).length > 0,
  };
}

/** The first three current question numbers behind a finding's response mark, in the mark's saved order. */
export function responseQuestions(finding: Finding, questions?: Record<string, { n: number } | undefined>) {
  const numbers = (finding.updatedOn?.questions ?? []).flatMap((id) => {
    const question = questions?.[id];
    return question ? [`Q${question.n}`] : [];
  });
  const shown = numbers.slice(0, 3);
  return { shown, more: numbers.length - shown.length };
}
