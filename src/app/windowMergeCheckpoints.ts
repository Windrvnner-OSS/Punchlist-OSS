import { z } from 'zod';
import { IMPORT_FIELDS } from '../domain/importExport';
import { fail, notFound } from '../domain/result';
import { checkpointOutcome, durableInput } from './windowCheckpointOutcome';
import { actionParseFailure } from './action';
import type { CatalogRequest } from './dispatchCatalog';
import {
  editResponseMerge, responseMergeView, setResponseMergeSide, settleResolvedMerges,
} from './drafting';
import type { Store } from './store';

const side = z.enum(['app', 'log']);
const sideFields = IMPORT_FIELDS.map(([field]) => field).filter((field) => field !== 'response');
const target = { ...durableInput, dealId: z.string().min(1), questionId: z.string().min(1) };
const merge = z.discriminatedUnion('kind', [
  z.strictObject({ ...target, kind: z.literal('text'), text: z.string() }),
  z.strictObject({ ...target, kind: z.literal('side'), field: z.enum(sideFields), side }),
  z.strictObject({ kind: z.literal('settle'), durable: z.literal(true) }),
]);

export type MergeCheckpointRequest = { name: 'CheckpointMerge'; input: z.input<typeof merge> };

export function dispatchMergeCheckpoint(store: Store, request: CatalogRequest) {
  if (request.name !== 'CheckpointMerge') return undefined;
  const parsed = merge.safeParse(request.input);
  if (!parsed.success) return actionParseFailure(parsed.error);
  const input = parsed.data;
  const state = store.get();
  if (input.kind === 'settle') {
    settleResolvedMerges(state);
    return checkpointOutcome(input.durable, null);
  }
  const question = state.questions[input.questionId];
  if (question?.dealId !== input.dealId) return fail(notFound('Question not found', input.questionId));
  const data = input.kind === 'text'
    ? editResponseMerge(input.questionId, input.text)
    : setResponseMergeSide(
      input.questionId, responseMergeView(input.questionId).fields, input.field, input.side,
    );
  return checkpointOutcome(input.durable, data ?? null);
}
