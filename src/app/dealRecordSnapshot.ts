import type { State } from './state';

export function dealRecordSnapshot(state: State, hasItems: boolean): State {
  return {
    ...state,
    questions: { ...state.questions },
    findings: { ...state.findings },
    tombstones: { ...state.tombstones },
    // Opening an empty deal does not copy the checklists already loaded for other deals.
    items: hasItems ? { ...state.items } : state.items,
    familyLinks: { ...state.familyLinks },
    familyLinkConflicts: { ...state.familyLinkConflicts },
    conflicts: { ...state.conflicts },
  };
}
