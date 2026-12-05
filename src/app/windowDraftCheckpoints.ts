import { z } from 'zod';
import { checkpointOutcome, durableInput } from './windowCheckpointOutcome';
import { actionParseFailure } from './action';
import {
  checkpointField, fieldDraftInput, findingEditCheckpoints, findingEditInput, findingDraftInput,
  nameCheckpoints, nameDraftInput, newFindingCheckpoints, retainDraft,
} from './draftCheckpointKeepers';
import { dispatchMergeCheckpoint, type MergeCheckpointRequest } from './windowMergeCheckpoints';
import type { CatalogRequest } from './dispatchCatalog';
import { keepNewDeal, newDealDraftInput } from './newDealDraft';
import type { Store } from './store';

const id = z.string().min(1);
const checkpoint = z.discriminatedUnion('kind', [
  z.strictObject({ ...durableInput, kind: z.literal('field'), key: id, draft: fieldDraftInput.nullable() }),
  z.strictObject({ ...durableInput, kind: z.literal('rename'), dealId: id, draft: nameDraftInput.nullable() }),
  z.strictObject({ ...durableInput, kind: z.literal('finding'), findingId: id, draft: findingEditInput.nullable() }),
  z.strictObject({ ...durableInput, kind: z.literal('newFinding'), dealId: id, draft: findingDraftInput.nullable() }),
  z.strictObject({ ...durableInput, kind: z.literal('newDeal'), draft: newDealDraftInput.nullable() }),
]);

export type DraftCheckpoint = z.input<typeof checkpoint>;
export type WindowDraftRequest = { name: 'CheckpointDraft'; input: DraftCheckpoint } | MergeCheckpointRequest;

export function dispatchDraftCheckpoint(store: Store, request: CatalogRequest) {
  if (request.name !== 'CheckpointDraft') return dispatchMergeCheckpoint(store, request);
  const parsed = checkpoint.safeParse(request.input);
  if (!parsed.success) return actionParseFailure(parsed.error);
  const input = parsed.data;
  switch (input.kind) {
    case 'field':
      checkpointField(input.key, input.draft);
      break;
    case 'rename':
      retainDraft(nameCheckpoints(), input.dealId, input.draft);
      break;
    case 'finding':
      retainDraft(findingEditCheckpoints(), input.findingId, input.draft);
      break;
    case 'newFinding':
      retainDraft(newFindingCheckpoints(), input.dealId, input.draft);
      break;
    case 'newDeal':
      keepNewDeal(input.draft);
      break;
  }
  return checkpointOutcome(input.durable, null);
}
