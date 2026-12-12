import { z } from 'zod';
import { plainCited } from '../../domain/citedValue';
import { ItemId, ItemResolution } from '../../domain/checklist';
import { DealId, QuestionId } from '../../domain/model';
import { fail, notFound, ok, rejected } from '../../domain/result';
import { sameContent } from '../../domain/versions';
import { define, type Plan } from '../command';
import { itemStanding, type State } from '../state';
import { unreadChecklist } from '../settledView';

export function resolutionItem(state: State, dealId: string, itemId: string) {
  const item = state.items[itemId];
  if (item?.dealId !== dealId) return fail(notFound('Checklist item not found', itemId));
  if (state.conflicts[itemId]) return fail(rejected('Choose a version of the checklist item first', itemId));
  return ok(item);
}

export function resolutionQuestion(state: State, dealId: string, questionId: string) {
  const question = state.questions[questionId];
  if (question?.dealId !== dealId) return fail(notFound('Question not found', questionId));
  if (state.conflicts[questionId]) return fail(rejected('Choose a version of the question first', questionId));
  if (question.status === 'closed') return fail(rejected('This question is closed', questionId));
  if (!plainCited(question.response).trim()) return fail(rejected('This question has no response', questionId));
  return ok(question);
}

/** #2: A flagged item follows its finding until that finding is closed. */
export function isFlagged(state: State, dealId: string, itemId: string) {
  const rows = state.checklists[dealId];
  const row = Array.isArray(rows) ? rows.find(({ id }) => id === itemId) : undefined;
  return (row && itemStanding(state, dealId, row).kind === 'finding')
    || Object.values(state.findings).some((finding) =>
      finding.dealId === dealId && finding.itemId === itemId
      && (finding.status !== 'closed' || !!state.conflicts[finding.id]));
}

const selectionInput = z.object({
  itemRev: z.number().int().describe('The revision of the item when it was selected'),
  question: z.object({
    id: QuestionId.describe('The id of the cited question'),
    rev: z.number().int().describe('The revision of the cited question when it was selected'),
  }).optional().describe('The question cited as the source, with its revision'),
});

function checkSelection(
  state: State, dealId: string, item: { id: string; rev: number; off: boolean },
  selection: z.infer<typeof selectionInput>,
) {
  if (item.rev !== selection.itemRev) return fail(rejected('The checklist item changed since selection', item.id));
  if (item.off) return fail(rejected('This checklist item is turned off', item.id));
  if (state.checklists[dealId] === 'failed') return fail(rejected(unreadChecklist(state, dealId), item.id));
  if (isFlagged(state, dealId, item.id)) return fail(rejected('This checklist item is flagged', item.id));
  if (!selection.question) return ok([]);
  const { id, rev } = selection.question;
  const question = resolutionQuestion(state, dealId, id);
  if (!question.ok) return question;
  if (question.value.rev !== rev) return fail(rejected('The question changed since selection', id));
  const expects: NonNullable<Plan['expects']> = [{ kind: 'question', id, rev }];
  return ok(expects);
}

export const ApplyItemResolution = define({
  name: 'ApplyItemResolution',
  description: 'Write or clear a checklist item resolution',
  confirms: false,
  input: z.object({
    dealId: DealId,
    itemId: ItemId,
    resolution: ItemResolution.optional().describe('The mark to write, omitted to clear it'),
    selection: selectionInput.optional().describe('The revisions checked when selecting a new mark'),
  }),
  targets: (_state, input) => [input.itemId],
  async prepare(store, { dealId, selection }) {
    if (selection) await store.refreshChecklist(dealId);
  },
  plan(state, { dealId, itemId, resolution, selection }, ctx) {
    const found = resolutionItem(state, dealId, itemId);
    if (!found.ok) return found;
    const item = found.value;
    const checked = selection ? checkSelection(state, dealId, item, selection) : ok([]);
    if (!checked.ok) return checked;
    const { resolution: previous, ...rest } = item;
    if (sameContent(previous, resolution)) return ok({ dealId, upserts: [], audit: [] });
    const record = { ...rest, updatedAt: ctx.at, ...(resolution && { resolution }) };
    return ok({
      dealId,
      upserts: [{ kind: 'item', record, expectedRev: item.rev }],
      expects: checked.value,
      audit: [{ kind: 'edited', recordId: itemId, dealId, field: 'resolution', from: previous, to: resolution }],
      inverse: { command: 'ApplyItemResolution', input: { dealId, itemId, resolution: previous } },
      message: resolution ? 'Item resolution recorded' : 'Item resolution cleared',
    });
  },
});
