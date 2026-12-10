import { recordLiveLoss, type SourceLossLedger } from './checklistLosses';
import { checklistPlaces, type Seen } from './ownReads';
import { sourceKey, type ConfirmPresent, type MissingSource } from './presentSources';

type FootprintSources = {
  confirm: ConfirmPresent | undefined;
  note: MissingSource;
  dealId: string;
  ledger: SourceLossLedger;
};

/** #417: Confirm only the row's actual owned reads and cited carry, not its whole selection. */
export function checklistLiveFootprint({ confirm, note, dealId, ledger }: FootprintSources) {
  return async (seen: Map<string, Seen>, reads: Map<string, Set<string>>) => {
    if (!confirm) return;
    const footprints = new Map<string, Set<string>>();
    for (const [id, reply] of seen) {
      if (reply.kind === 'weak') continue;
      const cited = checklistPlaces(reply).flatMap(({ docId }) => docId ? [docId] : []);
      footprints.set(id, new Set([...(reads.get(id) ?? []), ...cited]));
    }
    const ids = [...new Set([...footprints.values()].flatMap((sources) => [...sources]))];
    if (!ids.length) return;
    const { missing } = await confirm(dealId, ids);
    for (const source of missing) {
      recordLiveLoss(ledger, sourceKey(dealId, source.docId), source.reason);
      note({ dealId, rec: source }, source.reason);
    }
    for (const [id, footprint] of footprints) {
      const lost = missing.filter(({ docId }) => footprint.has(docId));
      if (!lost.length) continue;
      for (const { docId } of lost) reads.get(id)?.delete(docId);
      const reason = [...new Set(lost.map((source) => source.reason))].join(' ');
      seen.set(id, { kind: 'weak', away: true, why: reason, reason });
    }
  };
}
