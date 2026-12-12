import type { Finding } from '../domain/model';
import type { ChecklistRow } from '../ports';
import { workstreamFor } from './checklistWorkstream';
import { askBlock } from './asking';
import { itemStanding, versionsWord, type ItemKind, type State } from './state';
import { conflictLabel } from './recordLabel';

export const NO_GAP = 'This item no longer needs a question';

/** Turning an item off blocks a gap question. An open finding can still receive the question started on it. */
function targetUnavailable(kind: ItemKind, off: boolean, findingId: string | undefined, finding?: Finding) {
  if (findingId || kind === 'finding' || kind === 'gone') {
    if (!finding) return 'Its finding is no longer here';
    return askBlock(finding.status, false) ? 'Its finding is closed' : null;
  }
  if (askBlock(undefined, off)) return 'This item is turned off';
  return kind === 'gap' ? null : NO_GAP;
}

/** #840: the card names, validates and logs the finding the draft started on, even after the item is rechecked. */
export function checklistQuestionTarget(
  state: State, dealId: string, row: ChecklistRow, off: boolean, original?: string, firstRaised?: Finding,
) {
  const standing = itemStanding(state, dealId, row);
  const current = standing.finding?.id ?? standing.gone?.id
    ?? (standing.kind === 'finding' ? row.findingId : undefined);
  const findingId = original ?? (off ? firstRaised?.id : current);
  const finding = findingId ? state.findings[findingId] : undefined;
  const gone = findingId ? state.tombstones[findingId] : undefined;
  const conflict = findingId ? state.conflicts[findingId] : undefined;
  const conflictWhy = conflict
    ? `${conflictLabel(state, conflict)} has ${versionsWord(conflict.versions.length).toLowerCase()}. Choose one first`
    : null;
  const why = conflictWhy ?? targetUnavailable(standing.kind, off, findingId, finding);
  const currentFinding = current ? state.findings[current] : undefined;
  // Opening a kept draft lets the person see or copy it even while its finding has two versions.
  const askWhy = original ? null : conflictWhy;
  return {
    askedFinding: off ? finding : currentFinding, title: finding?.title ?? gone?.title ?? row.text, why, askWhy,
    // #840: a saved Checklist draft keeps its original item and finding links through a turn-off.
    links: { linkedItem: row.id, linkedFinding: findingId, workstream: workstreamFor(state, dealId, row.id, finding) },
  };
}
