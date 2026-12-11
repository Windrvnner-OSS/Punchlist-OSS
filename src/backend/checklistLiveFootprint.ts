import { recordLiveLoss, type SourceLossLedger } from './checklistLosses';
import { checklistPlaces, type Seen } from './ownReads';
import { sourceKey, type ConfirmPresent, type MissingSource } from './presentSources';

type FootprintSources = {
  confirm: ConfirmPresent | undefined;
  note: MissingSource;
  dealId: string;
  ledger: () => SourceLossLedger;
  required: (row: string, doc: string) => boolean;
};

type Reads = Map<string, Set<string>>;

function citedIds(reply: Seen) {
  return new Set(checklistPlaces(reply).flatMap(({ docId }) => docId ? [docId] : []));
}

async function confirmFootprint(sources: FootprintSources, ids: readonly string[]) {
  const { confirm, dealId, ledger, note } = sources;
  if (!confirm || !ids.length) return [];
  const { missing } = await confirm(dealId, ids);
  for (const source of missing) {
    recordLiveLoss(ledger(), sourceKey(dealId, source.docId), source.reason);
    note({ dealId, rec: source }, source.reason);
  }
  return missing;
}

function reconcileFootprint(
  reply: Seen, credit: Set<string> | undefined, missing: Awaited<ReturnType<typeof confirmFootprint>>,
  depends: (docId: string) => boolean,
): Seen {
  for (const { docId } of missing) credit?.delete(docId);
  if (reply.kind === 'weak') return reply;
  const reasons = new Set(missing.filter(({ docId }) => depends(docId)).map(({ reason }) => reason));
  if (!reasons.size) return reply;
  const reason = [...reasons].join(' ');
  return { kind: 'weak', away: true, why: reason, reason };
}

/** #417: Credit and notice ownership do not by themselves make a file a verdict dependency. */
export function checklistLiveFootprint(sources: FootprintSources) {
  const carried = new Map<string, Set<string>>();
  return {
    reset: (id: string) => carried.delete(id),
    restoreReads: async (id: string, saved: ReadonlySet<string> | undefined, reads: Reads) => {
      const credit = new Set(saved);
      for (const { docId } of await confirmFootprint(sources, [...credit])) credit.delete(docId);
      reads.set(id, credit);
    },
    carry: async (seen: Map<string, Seen>, reads: Reads, rows: readonly { id: string }[]) => {
      const footprints = rows.flatMap(({ id }) => {
        const reply = seen.get(id);
        if (!reply || reply.kind === 'weak') return [];
        const ids = new Set([...(reads.get(id) ?? []), ...citedIds(reply)]);
        return [{ id, reply, ids }];
      });
      const ids = new Set(footprints.flatMap(({ ids }) => [...ids]));
      const missing = await confirmFootprint(sources, [...ids]);
      for (const { id, reply, ids } of footprints) {
        const held = reconcileFootprint(reply, reads.get(id), missing, (docId) => ids.has(docId));
        seen.set(id, held);
        if (held.kind !== 'weak') carried.set(id, new Set([...(carried.get(id) ?? []), ...ids]));
      }
    },
    accept: async (id: string, reply: Seen, reads: Reads, requireOwnSurvivor?: true): Promise<Seen> => {
      const cited = citedIds(reply);
      const credit = reads.get(id);
      const own = requireOwnSurvivor ? new Set(credit) : undefined;
      const missing = await confirmFootprint(sources, [...new Set([...(credit ?? []), ...cited])]);
      const lostOwn = own && [...own].every((ownId) => missing.some(({ docId }) => docId === ownId)) ? own : undefined;
      return reconcileFootprint(reply, credit, missing, (docId) =>
        cited.has(docId) || carried.get(id)?.has(docId) === true || sources.required(id, docId)
        || lostOwn?.has(docId) === true);
    },
  };
}
