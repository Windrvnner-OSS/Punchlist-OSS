import { z } from 'zod';
import { IMPORT_FIELDS } from '../domain/importExport';
import { fail, notFound, ok } from '../domain/result';
import { actionParseFailure } from './action';
import type { CatalogRequest } from './dispatchCatalog';
import {
  editResponseMerge, responseMergeView, setResponseMergeSide,
} from './drafting';
import type { Store } from './store';

const side = z.enum(['app', 'log']);
const sideFields = IMPORT_FIELDS.map(([field]) => field).filter((field) => field !== 'response');
const target = { dealId: z.string().min(1), questionId: z.string().min(1) };
const merge = z.discriminatedUnion('kind', [
  z.strictObject({ ...target, kind: z.literal('text'), text: z.string() }),
  z.strictObject({ ...target, kind: z.literal('side'), field: z.enum(sideFields), side }),
]);

export type MergeCheckpointRequest = { name: 'CheckpointMerge'; input: z.input<typeof merge> };

export function dispatchMergeCheckpoint(store: Store, request: CatalogRequest) {
  if (request.name !== 'CheckpointMerge') return undefined;
  const parsed = merge.safeParse(request.input);
  if (!parsed.success) return actionParseFailure(parsed.error);
  const input = parsed.data;
  const state = store.get();
  const question = state.questions[input.questionId];
  if (question?.dealId !== input.dealId) return fail(notFound('Question not found', input.questionId));
  const data = input.kind === 'text'
    ? editResponseMerge(input.questionId, input.text)
    : setResponseMergeSide(
      input.questionId, responseMergeView(input.questionId).fields, input.field, input.side,
    );
  // #1739: The kept-text keeper saves after its short delay and on close, as before.
  return ok({ kind: 'action' as const, data: data ?? null });
}
