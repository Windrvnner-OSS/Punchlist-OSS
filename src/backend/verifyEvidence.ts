import type { DocRecord } from './documents';
import { splitBatch } from './agentBatches';
import { chained } from '../domain/errors';
import { isTooLong } from './limits';
import { reassessmentBatches } from './reassessReads';

export type VerifyLook = { stands: boolean; reason: string };

type ReadVerdict = (docs: DocRecord[], earlier: VerifyLook | null) => Promise<VerifyLook | null | undefined>;

/** #417: Only the final judgment over the carried evidence can settle a verification. */
export async function verifyEvidence(
  dealId: string, docs: DocRecord[], clean: Map<string, DocRecord>, width: number, look: ReadVerdict,
) {
  const pending = reassessmentBatches(docs.map((rec) => ({ dealId, rec })), clean, width);
  let verdict: VerifyLook | null = null;
  while (pending.length) {
    const batch = pending.shift()!;
    try {
      const next = await look(batch.recs.map(({ rec }) => rec), verdict);
      if (next === null) return null;
      if (next) verdict = next;
    } catch (error) {
      if (!isTooLong(error)) throw error;
      const split = splitBatch(batch);
      if (!split.length) throw chained(batch.recs.map(({ rec }) => rec.name).join(', '), error);
      pending.unshift(...split);
    }
  }
  return verdict;
}

export function verifyLook(reply: { stands?: unknown; reason?: unknown } | null | undefined): VerifyLook | null {
  const said = reply?.stands;
  const word = typeof said === 'string' ? said.trim().toLowerCase() : '';
  const stands = typeof said === 'boolean' ? said
    : ['true', 'yes'].includes(word) ? true : ['false', 'no'].includes(word) ? false : null;
  return stands === null ? null : { stands, reason: typeof reply?.reason === 'string' ? reply.reason : '' };
}
