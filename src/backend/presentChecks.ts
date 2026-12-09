import type { ChecklistItem } from './ai';
import { causeOf } from './aiFailure';
import type { Sent } from './agentKit';
import type { Checked } from './ownReads';
import { sourceKey, type Preparation } from './presentSources';
import type { RLine } from './rounds';

export function noteUnavailableInCheck(
  out: NonNullable<Checked>, preparation: Preparation, got: Sent[], items: ChecklistItem[],
  lostSome: (sent: Sent[], got: Sent[]) => boolean, awayWhy: (dealId: string, ids: string[]) => string,
): boolean {
  const unavailable = preparation.missing;
  if (!unavailable.size) return false;
  const present = got.filter(({ dealId, rec }) => !unavailable.has(sourceKey(dealId, rec.docId)));
  out.docs = present.map(({ rec }) => rec.docId);
  const blocked = present.length > 0 && lostSome(got, present);
  if (out.docs.length && !blocked) return false;
  const missingIds = got.filter((doc) => !present.includes(doc)).map(({ rec }) => rec.docId);
  const reason = blocked ? awayWhy(got[0].dealId, missingIds) : [...unavailable.values()].join(' ');
  for (const item of items) out.set(item.id, { kind: 'weak', why: reason, reason });
  return true;
}

export async function recordVerdict(
  say: (dealId: string, line: Pick<RLine, 'verified'>) => Promise<unknown>,
  dealId: string, round: string, verdict: {
    finding: string; stage: 'fast' | 'standard'; stands: boolean | null; marked: boolean; why: { error?: Error };
  },
) {
  const { stage, why, ...answer } = verdict;
  const reason = answer.stands === null && why.error ? { reason: causeOf(why.error) } : {};
  await say(dealId, { verified: { round, stage, findings: [{ ...answer, ...reason }] } });
}
