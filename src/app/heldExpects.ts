import type { RecordKind } from '../domain/model';
import type { Plan } from './command';
import type { State } from './state';

/**
 * #1739: A plan with nothing to write was made against this window's copy of its target records. Expecting the
 * revisions held makes the repository refuse it when another PC's newer copy is already stored.
 */
export function heldExpects(state: State, targets: string[]): NonNullable<Plan['expects']> {
  const tables = {
    deal: state.deals, question: state.questions, finding: state.findings, item: state.items,
    familyLink: state.familyLinks, firmList: state.firmList, member: state.members,
  } as const;
  return targets.flatMap((id) => (Object.entries(tables) as [RecordKind, Record<string, { rev: number }>][])
    .flatMap(([kind, table]) => (table[id] ? [{ kind, id, rev: table[id].rev }] : [])));
}
