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

export function documentReadRetryAt({ at, tries }: { at: string; tries: number }): number {
  return Date.parse(at) + control.timings.describeRest * 5 ** (tries - 1);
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
    || now >= documentReadRetryAt(failure);
}

function state(record: DocRecord): string {
  return JSON.stringify([record.hash, record.relations, record.relationAttempt, record.relationRound]);
}

function recordMiss(
  port: RelationPort, dealId: string, before: DocRecord, error: unknown, canWrite: () => boolean, ids: string[],
): boolean {
  if (port.stoppedError(error)) throw error;
  port.failure(before.docId, error);
  if (port.unreachable(error)) throw error;
  if (!canWrite()) return false;
  port.missed(dealId, before.docId, before.relations?.comparison?.revised === null ? ids : undefined);
  return true;
}

async function readClaimed(
  port: RelationPort, dealId: string, before: DocRecord, ids: string[], canWrite: () => boolean,
) {
  if (!canWrite()) return false;
  let proposal: DocumentRelations | undefined;
  try {
    proposal = await port.read(dealId, before);
  } catch (error) {
    return recordMiss(port, dealId, before, error, canWrite, ids);
  }
  if (!proposal || !canWrite()) return false;
  port.relate(dealId, before.docId, proposal, proposal.comparison?.revised === null ? ids : undefined);
  return true;
}

export function relationRounds(port: RelationPort) {
  const pending = new Map<string, Set<string>>();

  function rememberPending(dealId: string, records: DocRecord[], requested: string[]) {
    const ids = new Set(records.map(({ docId }) => docId));
    const deferred = pending.get(dealId) ?? new Set<string>();
    pending.set(dealId, deferred);
    for (const id of deferred) {
      if (!ids.has(id)) deferred.delete(id);
    }
    const wanted = new Set(requested);
    for (const record of records) {
      if (record.relations) deferred.delete(record.docId);
      else if (wanted.has(record.docId) && record.summary !== undefined) deferred.add(record.docId);
    }
    return { deferred, mark: [...ids].sort() };
  }

  async function readOne(dealId: string, before: DocRecord, ids: string[]) {
    const id = before.docId;
    const expected = state(before);
    const canWrite = () => {
      if (port.stopped()) return false;
      const current = port.records(dealId).find(({ docId }) => docId === id);
      return !!current && state(current) === expected;
    };
    let settled = false;
    await port.claimed(dealId, id, async () => {
      settled = await readClaimed(port, dealId, before, ids, canWrite);
    });
    return settled;
  }

  async function round(dealId: string, requested: string[], retried: Set<string>, admitOnly: boolean) {
    const records = port.records(dealId);
    const { deferred, mark } = rememberPending(dealId, records, requested);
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
