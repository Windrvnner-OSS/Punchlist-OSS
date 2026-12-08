/** How much of a deal's documents other deals hold, as `limits.dealOverlap*` in the control file sets it. */
export interface OverlapRules {
  /** the flag is raised when more than this percent of the deal's documents are shared */
  percent: number;
  /** a document this many other deals hold is common material (precedent forms), and is never counted */
  commonIn: number;
  /** the fewest shared documents that raise the flag, so one shared file never does */
  least: number;
}

/** `docs` of this deal's `of` documents are held by `deals` (each with how many of them), the one with most first. */
export interface DealOverlap {
  docs: number;
  of: number;
  deals: { dealId: string; docs: number }[];
}

/**
 * Whether other deals hold enough of this deal's documents to say so. `mine` is the document id of each of this
 * deal's documents; `others` is, for each other deal, which of those ids it holds (same content, whatever the name).
 * The share is out of all of this deal's documents, none left out.
 */
export function dealOverlap(mine: string[], others: Map<string, Set<string>>, rules: OverlapRules): DealOverlap | null {
  const holders = new Map<string, string[]>();
  for (const [dealId, held] of others) {
    for (const docId of held) {
      const by = holders.get(docId) ?? [];
      by.push(dealId);
      holders.set(docId, by);
    }
  }
  const counted = (docId: string) => {
    const by = holders.get(docId)?.length ?? 0;
    return by > 0 && by < rules.commonIn;
  };
  const sharedIds = mine.filter(counted);
  const shared = sharedIds.length;
  if (shared < rules.least || shared * 100 <= mine.length * rules.percent) return null;
  const perDeal = new Map<string, number>();
  for (const docId of sharedIds) {
    for (const dealId of holders.get(docId) ?? []) perDeal.set(dealId, (perDeal.get(dealId) ?? 0) + 1);
  }
  const deals = [...perDeal].map(([dealId, docs]) => ({ dealId, docs }));
  deals.sort((a, b) => b.docs - a.docs || (a.dealId < b.dealId ? -1 : 1));
  return { docs: shared, of: mine.length, deals };
}
