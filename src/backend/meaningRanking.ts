import type { MeaningIndexStatus } from '../domain/meaningSearch';
import { fail, failureParts, ok, resultError, type Result } from '../domain/result';
import { noted } from '../ports/errorNotes';
import type { ChatDocumentRanking, DealDoc } from './agentKit';
import type { DocRecord } from './documents';
import type { MeaningSearch } from './meaningSearch';

export interface DocumentRanking {
  records: DocRecord[];
  filtered?: number;
  meaningIndex: MeaningIndexStatus;
}

type Order = {
  filtered?: number;
  keyword: () => DocumentRanking;
  notedMissing?: Set<string>;
  pathOf: (record: DocRecord) => string;
  present: (scored: DocRecord[]) => DocRecord[];
};

const compare = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;

export function emptyMeaningRanking(): DocumentRanking {
  return { records: [], meaningIndex: { serving: null, indexed: 0, total: 0, unembedded: 0 } };
}

/** Apply draft and secondary presentation only to the cosine-scored segment (#1823). */
export async function rankMeaning(
  meaning: MeaningSearch, dealId: string, query: string, eligible: DocRecord[], order: Order,
): Promise<Result<DocumentRanking>> {
  if (!eligible.length) return ok({ ...emptyMeaningRanking(), filtered: order.filtered });
  const { result, status, missingModel } = await meaning.rank(dealId, query, eligible.map(({ docId }) => docId));
  if (!result.ok) {
    // A missing optional model uses the same keyword ranking as meaning search off (#2163).
    if (missingModel) {
      const { message } = failureParts(result.error);
      if (!order.notedMissing?.has(message)) {
        noted(resultError(result.error), 'Document search used keyword ranking');
        order.notedMissing?.add(message);
      }
      return ok(order.keyword());
    }
    return result.error.kind === 'failed' && status ? fail({ ...result.error, meaningIndex: status }) : result;
  }

  const byPath = (left: DocRecord, right: DocRecord) =>
    compare(order.pathOf(left), order.pathOf(right)) || compare(left.docId, right.docId);
  const { scored, tail } = orderMeaning(eligible, result.value, ({ docId }) => docId, byPath);
  const records = [...order.present(scored), ...tail];
  return ok({ records, meaningIndex: status ?? null, filtered: order.filtered });
}

/** Order cosine matches before the unembedded tail, with the caller's stable tie order. */
export function orderMeaning<T>(
  eligible: T[], scores: ReadonlyMap<string, number>, idOf: (record: T) => string, tie: (left: T, right: T) => number,
) {
  const scored: { record: T; score: number }[] = [];
  const tail: T[] = [];
  for (const record of eligible) {
    const score = scores.get(idOf(record));
    if (score === undefined) tail.push(record);
    else scored.push({ record, score });
  }
  scored.sort((left, right) => right.score - left.score || tie(left.record, right.record));
  tail.sort(tie);
  return { scored: scored.map(({ record }) => record), tail };
}

export function interleave<T>(lists: T[][]): T[] {
  const rows: T[] = [];
  const length = lists.reduce((longest, list) => Math.max(longest, list.length), 0);
  for (let index = 0; index < length; index++) {
    for (const list of lists) {
      if (index < list.length) rows.push(list[index]);
    }
  }
  return rows;
}

/** Interleave deals within each segment before cutting the existing chat batches (#1823). */
export async function rankChatDocuments(
  deals: readonly string[], rank: (dealId: string, notedMissing: Set<string>) => Promise<Result<DocumentRanking>>,
): Promise<Result<ChatDocumentRanking>> {
  const scored: DealDoc[][] = [];
  const tail: DealDoc[][] = [];
  let filtered = 0;
  let meaning: ChatDocumentRanking['meaning'] = null;
  const notedMissing = new Set<string>();
  for (const dealId of deals) {
    const result = await rank(dealId, notedMissing);
    if (!result.ok) return result;
    const { records, meaningIndex } = result.value;
    filtered += result.value.filtered ?? 0;
    const rows = records.map((rec) => ({ dealId, rec }));
    if (!meaningIndex) {
      scored.push(rows);
      continue;
    }
    meaning ??= { ranked: 0, unembedded: 0 };
    const ranked = meaningIndex.total - meaningIndex.unembedded;
    meaning.ranked += ranked;
    meaning.unembedded += meaningIndex.unembedded;
    scored.push(rows.slice(0, ranked));
    tail.push(rows.slice(ranked));
  }
  return ok({ rows: [...interleave(scored), ...interleave(tail)], meaning, ...(filtered ? { filtered } : {}) });
}
