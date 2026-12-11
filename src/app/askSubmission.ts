import { z } from 'zod';
import { FindingId } from '../domain/model';
import { fail, notFound, ok, rejected } from '../domain/result';
import { findingAskTarget } from './asking';
import { checklistQuestionTarget } from './checklistQuestion';
import { findingItem, namedItem, type State } from './state';

export const AskOrigin = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('finding').describe('The question is asked from a finding'),
    findingId: FindingId,
    itemId: z.string().min(1).nullable().describe('The checklist item the finding is about, or null when none'),
  }),
  z.object({
    kind: z.literal('checklist').describe('The question is asked from a checklist item'),
    itemId: z.string().min(1).describe('The checklist item the question is asked for'),
    findingId: FindingId.optional().describe('The finding the item is flagged by, when one'),
  }),
]);

function fromFinding(state: State, dealId: string, findingId: string, itemId: string | null) {
  const finding = state.findings[findingId];
  if (finding?.dealId !== dealId) return fail(notFound('That finding is not on this deal', findingId));
  const item = findingItem(state, finding);
  const target = findingAskTarget(state, finding, item);
  if (target.why) return fail(rejected(target.why));
  if (itemId !== null && item?.id !== itemId) {
    return fail({ kind: 'rejected', message: 'The checklist item changed or could not be read', recordId: itemId });
  }
  // A row that appeared while the ask waited cannot add a link the person did not submit.
  return ok({ ...target.links, linkedItem: itemId ?? undefined });
}

function fromChecklist(state: State, dealId: string, itemId: string, findingId?: string) {
  const item = namedItem(state, dealId, itemId);
  if (!item) return fail(notFound('That item is not on this deal’s checklist', itemId));
  const rows = state.checklists[dealId];
  const checked = Array.isArray(rows) ? rows.find(({ id }) => id === itemId) : undefined;
  // A gap draft cannot silently switch to a newly raised finding while its save waits.
  const unchecked = { id: item.id, text: item.text, result: 'unchecked' as const, docs: [] };
  const row = !findingId && checked?.result !== 'gap' ? unchecked : checked ?? unchecked;
  const target = checklistQuestionTarget(state, dealId, row, item.off, findingId);
  return target.why ? fail(rejected(target.why)) : ok(target.links);
}

/** Resolve the links from current state when the numbered write reaches its turn. */
export function linksForAsk(state: State, dealId: string, origin: z.infer<typeof AskOrigin>) {
  if (origin.kind === 'finding') return fromFinding(state, dealId, origin.findingId, origin.itemId);
  return fromChecklist(state, dealId, origin.itemId, origin.findingId);
}
