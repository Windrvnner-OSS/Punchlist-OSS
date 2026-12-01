/** How far a deal's indexing and review have got, handed back as data. */
import { z } from 'zod';
import type { Result } from '../../domain/result';
import type { DealProgress, DocumentService } from '../../ports';
import { dealMissing, defineAction } from '../action';
import { settled } from '../settled';

type Polled = Extract<Awaited<ReturnType<DocumentService['poll']>>, { ok: true }>['value'];
/** The poll as the service gave it, and the review's progress when the model service has it. */
export interface IndexingResult { indexing: Polled; review?: DealProgress }

export const IndexingProgress = defineAction({
  name: 'IndexingProgress',
  description: 'Read how far the indexing of a deal\'s folders has got, and how far its review has',
  confirms: false,
  input: z.object({ dealId: z.string().min(1).describe('The deal whose progress to read') }),
  run: async (store, input): Promise<Result<IndexingResult>> => {
    const missing = dealMissing(store, input.dealId);
    if (missing) return missing;
    const { docs, ai } = store.services;
    const indexing = await settled(() => docs.poll(input.dealId));
    if (!indexing.ok) return indexing;
    if (!ai.progress) return { ok: true as const, value: { indexing: indexing.value } };
    const progress = ai.progress;
    const review = await settled(() => progress.call(ai, input.dealId));
    if (!review.ok) return review;
    return { ok: true as const, value: { indexing: indexing.value, review: review.value } };
  },
});
