import { z } from 'zod';
import type { CatalogRequest } from './dispatchCatalog';
import type { Store } from './store';
import { dispatchDraftCheckpoint } from './windowDraftCheckpoints';

const durable = z.object({ durable: z.literal(true) });

/** #1739: An in-flight window save or read can finish after close. Its checkpoint only writes to the local keeper. */
export function dispatchLateWindowCheckpoint(store: Store, request: CatalogRequest) {
  if (request.name !== 'CheckpointDraft' && request.name !== 'CheckpointMerge') return undefined;
  if (!durable.safeParse(request.input).success) return undefined;
  return dispatchDraftCheckpoint(store, request);
}
