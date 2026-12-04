import { z } from 'zod';
import { fail, ok } from '../domain/result';
import { actionParseFailure } from './action';
import { setComposerText } from './composerDrafts';
import { convKey } from './conversationScope';
import {
  fieldCheckpoints, fieldDraftInput, findingEditCheckpoints, findingEditInput, findingDraftInput,
  nameCheckpoints, nameDraftInput, newFindingCheckpoints, retainDraft,
} from './draftCheckpointKeepers';
import { dispatchMergeCheckpoint, type MergeCheckpointRequest } from './windowMergeCheckpoints';
import type { CatalogRequest } from './dispatchCatalog';
import { flushKeptDrafts } from './keptText';
import { keepNewDeal, newDealDraftInput } from './newDealDraft';
import type { Store } from './store';
import { scopeInput } from './windowConversationScope';

const id = z.string().min(1);
const checkpoint = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('field'), key: id, draft: fieldDraftInput.nullable() }),
  z.strictObject({ kind: z.literal('rename'), dealId: id, draft: nameDraftInput.nullable() }),
  z.strictObject({ kind: z.literal('finding'), findingId: id, draft: findingEditInput.nullable() }),
  z.strictObject({ kind: z.literal('newFinding'), dealId: id, draft: findingDraftInput.nullable() }),
  z.strictObject({ kind: z.literal('newDeal'), draft: newDealDraftInput.nullable() }),
  z.strictObject({ kind: z.literal('composer'), scope: scopeInput, text: z.string() }),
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
      retainDraft(fieldCheckpoints(), input.key, input.draft);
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
    case 'composer':
      setComposerText(convKey(input.scope), input.text);
      break;
  }
  return flushKeptDrafts()
    ? ok({ kind: 'action' as const, data: null })
    : fail({ kind: 'failed', message: 'The draft could not be saved on this PC' });
}
