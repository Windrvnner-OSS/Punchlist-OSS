import { noted } from '../ports/errorNotes';
import type { ReadAttempt } from './documentReadRetry';
import type { DocRecord } from './documents';

type Failure = ReadAttempt & { hash: string };

/** #434: The local observation still counts when the shared write is unavailable. */
export function descriptionAttempts(clock: () => string, save?: (dealId: string, docId: string) => void) {
  const local = new Map<string, Map<string, Failure>>();

  function failure(dealId: string, record: Pick<DocRecord, 'docId' | 'hash' | 'undescribed'>) {
    const mine = local.get(dealId)?.get(record.docId);
    const saved = record.undescribed;
    return mine && mine.hash === record.hash && (!saved || mine.tries > saved.tries) ? mine : saved;
  }

  function miss(dealId: string, record: DocRecord) {
    const failures = local.get(dealId) ?? new Map<string, Failure>();
    local.set(dealId, failures);
    const { docId, hash } = record;
    failures.set(docId, { hash, tries: (failure(dealId, record)?.tries ?? 0) + 1, at: clock() });
    try {
      save?.(dealId, docId);
    } catch (error) {
      noted(error, 'marking a document as not described');
    }
  }

  return {
    failure,
    miss,
    missArrivals(
      dealId: string, sent: readonly DocRecord[], current: readonly DocRecord[],
      open: ReadonlySet<string>, report: () => void,
    ) {
      const records = new Map(current.map((record) => [record.docId, record]));
      const missed = sent.flatMap(({ docId, hash }) => {
        const record = records.get(docId);
        return open.has(docId) && record?.hash === hash && record.summary === undefined ? [record] : [];
      });
      if (!missed.length) return false;
      report();
      for (const record of missed) miss(dealId, record);
      return true;
    },
    prune(dealId: string, records: readonly DocRecord[]) {
      const failures = local.get(dealId);
      if (!failures?.size) return;
      const pending = new Set(records.filter(({ summary }) => summary === undefined).map(({ docId }) => docId));
      for (const id of failures.keys()) if (!pending.has(id)) failures.delete(id);
      if (!failures.size) local.delete(dealId);
    },
    forget: (dealId: string) => local.delete(dealId),
  };
}
