import { control } from '../control';
import type { DocRecord, DocumentRelations } from './documents';

interface RelationPort {
  records(dealId: string): DocRecord[];
  claimed(dealId: string, id: string, run: () => Promise<void>): Promise<void>;
  read(dealId: string, subject: DocRecord): Promise<DocumentRelations | undefined>;
  relate(dealId: string, id: string, result: DocumentRelations, mark?: string[]): void;
  missed(dealId: string, id: string, mark?: string[]): void;
  now(): number;
  stopped(): boolean;
  stoppedError(error: unknown): boolean;
  unreachable(error: unknown): boolean;
  failure(id: string, error: unknown): void;
}

function due(record: DocRecord, now: number, ids: string[]): boolean {
  if (record.summary === undefined) return false;
  const comparison = record.relations?.comparison;
  if (record.relations) {
    if (!comparison || comparison.revised !== null) return false;
    const previous = new Set(record.relationRound);
    return ids.some((id) => !previous.has(id));
  }
  const failure = record.relationAttempt;
  return !failure || failure.tries >= control.limits.describeTries
    || now - Date.parse(failure.at) >= control.timings.describeRest * 5 ** (failure.tries - 1);
}

function state(record: DocRecord): string {
  return JSON.stringify([record.hash, record.relations, record.relationAttempt, record.relationRound]);
}

export function relationRounds(port: RelationPort) {
  const pending = new Map<string, Set<string>>();

  async function readOne(dealId: string, before: DocRecord, ids: string[]) {
    const id = before.docId;
    const expected = state(before);
    const unchanged = () => {
      const current = port.records(dealId).find(({ docId }) => docId === id);
      return current && state(current) === expected;
    };
    let settled = false;
    await port.claimed(dealId, id, async () => {
      if (port.stopped() || !unchanged()) return;
      let proposal: DocumentRelations | undefined;
      try {
        proposal = await port.read(dealId, before);
      } catch (error) {
        if (port.stoppedError(error)) throw error;
        port.failure(id, error);
        if (port.unreachable(error)) throw error;
        if (unchanged() && !port.stopped()) {
          port.missed(dealId, id, before.relations?.comparison?.revised === null ? ids : undefined);
          settled = true;
        }
        return;
      }
      if (proposal && unchanged() && !port.stopped()) {
        port.relate(dealId, id, proposal, proposal.comparison?.revised === null ? ids : undefined);
        settled = true;
      }
    });
    return settled;
  }

  async function round(dealId: string, requested: string[], retried: Set<string>, admitOnly: boolean) {
    const records = port.records(dealId);
    const ids = new Set(records.map(({ docId }) => docId));
    const mark = [...ids].sort();
    const deferred = pending.get(dealId) ?? new Set<string>();
    pending.set(dealId, deferred);
    const wanted = new Set(requested);
    for (const id of deferred) if (!ids.has(id)) deferred.delete(id);
    for (const record of records) {
      if (record.relations) deferred.delete(record.docId);
      else if (wanted.has(record.docId) && record.summary !== undefined) deferred.add(record.docId);
    }
    if (admitOnly) return;
    for (const record of records) {
      if (port.stopped()) break;
      const { docId, relations } = record;
      const eligible = relations || deferred.has(docId) || record.relationAttempt !== undefined;
      if (!eligible || retried.has(docId) || !due(record, port.now(), mark)) continue;
      retried.add(docId);
      if (await readOne(dealId, record, mark)) deferred.delete(docId);
    }
  }

  return round;
}
