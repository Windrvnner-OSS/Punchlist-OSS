/** How far a deal's indexing and review have got, handed back as data. */
import { z } from 'zod';
import { ok, type Result } from '../../domain/result';
import type { DealProgress, DocumentService } from '../../ports';
import { dealMissing, defineAction } from '../action';
import { documentCounts } from '../documentCounts';
import { settled } from '../settled';

type Polled = Extract<Awaited<ReturnType<DocumentService['poll']>>, { ok: true }>['value'];
/** The poll as the service gave it, and the review's progress when the model service has it. */
type DocumentCounts = Extract<Awaited<ReturnType<typeof documentCounts>>, { ok: true }>['value'];
interface IndexingResult { indexing: Polled & { documents?: DocumentCounts }; review?: DealProgress }

export const IndexingProgress = defineAction({
  name: 'IndexingProgress',
  description: 'Read indexing progress, document read counts and review progress',
  confirms: false,
  input: z.object({ dealId: z.string().min(1).describe('The deal whose progress to read') }),
  run: async (store, input): Promise<Result<IndexingResult>> => {
    const missing = dealMissing(store, input.dealId);
    if (missing) return missing;
    const { docs, ai } = store.services;
    const indexing = await settled(() => docs.poll(input.dealId));
    if (!indexing.ok) return indexing;
    const documents = await documentCounts(docs, input.dealId);
    if (!documents.ok) return documents;
    const poll = documents.value ? { ...indexing.value, documents: documents.value } : indexing.value;
    if (!ai.progress) return ok({ indexing: poll });
    const progress = ai.progress;
    const review = await settled(() => progress.call(ai, input.dealId));
    if (!review.ok) return review;
    return ok({ indexing: poll, review: review.value });
  },
});
