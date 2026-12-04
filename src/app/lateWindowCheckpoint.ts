import { z } from 'zod';
import type { CatalogRequest } from './dispatchCatalog';
import type { Store } from './store';
import { dispatchDraftCheckpoint } from './windowDraftCheckpoints';

const durable = z.object({ durable: z.literal(true) });
const isCheckpoint = (request: CatalogRequest) =>
  request.name === 'CheckpointDraft' || request.name === 'CheckpointMerge';

/** #1739: An in-flight window save or read can finish after close. Its checkpoint only writes to the local keeper. */
export function dispatchLateWindowCheckpoint(store: Store, request: CatalogRequest) {
  if (!isCheckpoint(request) || !durable.safeParse(request.input).success) return undefined;
  return dispatchDraftCheckpoint(store, request);
}

/** #1739: Folder replacement flushes mounted fields first; those checkpoints only write the local keeper too. */
export function dispatchReplacementCheckpoint(store: Store, request: CatalogRequest) {
  return isCheckpoint(request) ? dispatchDraftCheckpoint(store, request) : undefined;
}
