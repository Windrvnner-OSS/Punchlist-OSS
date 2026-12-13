import { firmOf } from '../domain/checklist';
import type { Deal, Finding } from '../domain/model';
import { checkingSays } from './checking';
import { checklistRows } from './checklistView';
import { folderIndexCounts, liveFolders } from './indexing';
import { offFindingCount, versionsWord, type State } from './state';

/** Overview keeps the progress report while the Checklist's filter counts are unavailable. */
export function checklistStandingCounts(state: State, dealId: string) {
  const { counts } = checklistRows(state, dealId);
  let standing = counts;
  if (Array.isArray(state.checklists[dealId])) {
    if (!counts.all) return null;
  } else {
    const progress = state.progress[dealId]?.checklist;
    if (!progress || (!progress.items && !counts.off)) return null;
    const { findings, gaps, satisfied, unsettled } = progress;
    standing = {
      // all counts the turned-off items too, as the loaded Checklist's own count does, so the number never changes
      // when the rows arrive
      ...counts, all: findings + gaps + satisfied + unsettled + counts.off,
      finding: findings, gap: gaps, open: unsettled, satisfied,
    };
  }
  return {
    ...standing,
    toResolve: standing.finding + standing.gap + standing.gone,
    settled: standing.satisfied + standing.person,
    offOpen: offFindingCount(state, dealId),
  };
}

/** Standings reflect the saved finding status, regardless of which rows the Findings filters show. */
export function findingCounts(state: Pick<State, 'findings'>, dealId: string) {
  return tallyFindings(Object.values(state.findings).filter((finding) => finding.dealId === dealId));
}

export function tallyFindings(findings: Finding[]) {
  const counts = { total: 0, open: 0, reassess: 0, closed: 0 };
  for (const finding of findings) {
    counts.total++;
    counts[finding.status]++;
    if (finding.status === 'open' && finding.updated) counts.reassess++;
  }
  return counts;
}

/** #196: The ids of the deal's findings and questions that exist in two versions, which a person must choose between. */
export function competingVersions(state: Pick<State, 'findings' | 'questions' | 'conflicts'>, dealId: string) {
  const inTwo = (records: Record<string, { dealId: string }>) => Object.entries(records)
    .filter(([id, record]) => record.dealId === dealId && state.conflicts[id]).map(([id]) => id);
  return { findings: inTwo(state.findings), questions: inTwo(state.questions) };
}

/** The Overview and tab count each question once, by its saved status. */
export function questionCounts(state: Pick<State, 'questions'>, dealId: string) {
  const counts = { total: 0, open: 0, answered: 0, closed: 0 };
  for (const question of Object.values(state.questions)) {
    if (question.dealId !== dealId) continue;
    counts.total++;
    counts[question.status]++;
  }
  return counts;
}

/** Why a deal cannot be changed: two versions, else the reason that holds for every deal (`inherited`), or null. */
export function dealLockReason(
  state: Pick<State, 'conflicts'>, deal: Pick<Deal, 'id' | 'name'>, inherited: string | null,
): string | null {
  const versions = conflictVersionCount(state, deal.id);
  if (versions === undefined) return inherited;
  return `${deal.name} has ${versionsWord(versions).toLowerCase()}. Choose one first`;
}

function conflictVersionCount(state: Pick<State, 'conflicts'>, recordId: string) {
  return state.conflicts[recordId]?.versions.length;
}

export function indexingTotals(state: Pick<State, 'indexing'>, deal: Pick<Deal, 'id' | 'folders'>) {
  const folders = liveFolders(state, deal);
  return { folders: folders.length, ...folderIndexCounts(folders) };
}

export function firmListRows(state: Pick<State, 'firmList' | 'conflicts'>) {
  return firmOf(state.firmList).lists.map(({ layer, name, id, items, by, at }) => (
    { layer, name, id, items: items.length, by, at, versions: state.conflicts[id]?.versions.length ?? 1 }
  ));
}

/** What the firm's checklist shelf footer showed: how many lists and items, and whether a general list exists. */
export function firmListTotals(state: Pick<State, 'firmList'>) {
  const { lists } = firmOf(state.firmList);
  const items = lists.reduce((sum, list) => sum + list.items.length, 0);
  return { lists: lists.length, items, general: lists.some((list) => list.layer === 'broad') };
}

/** The check line counts unchecked rows in the last check, once the first pass is no longer indexing. */
export function uncheckedChecklistCount(
  state: Pick<State, 'checklists'>, deal: Pick<Deal, 'id' | 'stage'>,
) {
  const rows = state.checklists[deal.id];
  if (deal.stage === 'indexing' || !Array.isArray(rows)) return 0;
  return rows.filter((row) => row.result === 'unchecked').length;
}

export function checkLeftCount(check: State['checks'][string] | undefined, deep: boolean) {
  if (deep || check?.failedAt || !check?.left || check.left.changed) return 0;
  return check.left.items + check.left.findings;
}

/** What kind of check is due and whether to report a stale check. */
export function checkLine(state: State, dealId: string) {
  const check = state.checks[dealId];
  const deal = state.deals[dealId];
  if (!deal) return null;
  const deep = !!check?.offerDeep && !check.left && !check.failedAt;
  // what the latest check left out can be checked on its own while the documents are the ones it checked
  const rest = checkLeftCount(check, deep);
  const shared = checkingSays(check?.checking, check?.busy === 'deep');
  // checklist items no check has reached yet, such as items brought in since the last one; not while the first pass
  // is still reading
  const unchecked = uncheckedChecklistCount(state, deal);
  const warn = !check?.busy && (!!check?.failedAt || !!check?.left || deep || unchecked > 0);
  const kind = lineKind(check, !!shared || !!check?.busy, deep, unchecked);
  return kind && { kind, warn, deep, rest, shared, unchecked };
}

/**
 * What takes the line, in order: a running check, a failed one, a left-out part, a spot check that disagreed,
 * unchecked items.
 */
const lineKind = (check: State['checks'][string] | undefined, running: boolean, deep: boolean, unchecked: number) =>
  running ? 'running' as const : check?.failedAt ? 'failed' as const : check?.left ? 'left' as const
    : deep ? 'deep' as const : unchecked ? 'unchecked' as const : null;
