import { z } from 'zod';
import { ok } from '../domain/result';
import type { Failure } from '../domain/result';
import { flushKeptDraftsResult } from './keptText';
import type { Store } from './store';

export const durableInput = { durable: z.boolean().optional() };

// #1739: Ordinary editing leaves the write to the keeper's delay or the window close.
export function checkpointOutcome<T>(durable: boolean | undefined, data: T) {
  if (durable) {
    const saved = flushKeptDraftsResult();
    if (!saved.ok) return saved;
  }
  return ok({ kind: 'action' as const, data });
}

/** #1739: A draft the keeper refused is reported, and its delayed save stays armed to try again. */
export function reportDraftRefusal(store: Store, error: Failure) {
  store.toast(`Draft not saved: ${error.message}`, 'warn');
}
