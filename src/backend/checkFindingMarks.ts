import type { ChecklistItem } from './ai';
import type { Raised } from './aiRecordProjections';

interface RewordedItems {
  reworded: () => ChecklistItem[];
  latest: ReadonlyMap<string, { finding?: string }>;
  renote: (item: ChecklistItem) => Promise<void>;
}

/** Rewording marks an open finding for review without checking it again or raising another. */
export async function markReworded(
  dealId: string, context: RewordedItems, marked: string[],
  mark: (dealId: string, id: string, why: string) => Promise<boolean>,
) {
  for (const item of context.reworded()) {
    const id = context.latest.get(item.id)!.finding!;
    const why = 'The checklist item it was raised on has been reworded';
    if (await mark(dealId, id, why) && !marked.includes(id)) marked.push(id);
    await context.renote(item);
  }
}

/** The complete document inventory already tells us which findings cite a missing source. */
export async function markFindingsWithMissingSources(
  dealId: string,
  context: { findings: Raised[]; current: Pick<ReadonlySet<string>, 'has'> },
  marked: string[],
  mark: (dealId: string, id: string, why: string) => Promise<boolean>,
) {
  for (const finding of context.findings) {
    if (!finding.sources.some((source) => source.docId && !context.current.has(source.docId))) continue;
    if (await mark(dealId, finding.id, 'A document it cites is no longer in the data room')) marked.push(finding.id);
  }
}
