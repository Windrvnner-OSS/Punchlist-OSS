import type { ReadRetryDecision } from './documentReadRetry';
import type { DocRecord, DocumentRelations } from './documents';

interface RelationPort {
  records(dealId: string): DocRecord[];
  claimed(dealId: string, id: string, run: () => Promise<void>): Promise<void>;
  read(dealId: string, subject: DocRecord): Promise<DocumentRelations | undefined>;
  relate(dealId: string, id: string, result: DocumentRelations, mark?: string[]): void;
  missed(dealId: string, id: string): void;
  decision(dealId: string, record: DocRecord): ReadRetryDecision;
  stopped(dealId: string): boolean;
  stoppedError(error: unknown): boolean;
  unreachable(error: unknown): boolean;
  failure(id: string, error: unknown): void;
}

/** #434: A removal alone is not new comparison evidence. */
export function hasNewRelationEvidence(record: DocRecord, visible: ReadonlySet<string>): boolean {
  const previous = new Set(record.relationRound);
  if (previous.size < visible.size) return true;
  for (const id of visible) if (!previous.has(id)) return true;
  return false;
}

function state(record: DocRecord): string {
  return JSON.stringify([record.hash, record.relations, record.relationAttempt, record.relationRound]);
}

function recordMiss(
  port: RelationPort, dealId: string, before: DocRecord, error: unknown, canWrite: () => boolean,
): boolean {
  if (port.stoppedError(error)) throw error;
  port.failure(before.docId, error);
  if (port.unreachable(error)) throw error;
  if (!canWrite()) return false;
  port.missed(dealId, before.docId);
  return true;
}

async function readClaimed(
  port: RelationPort, dealId: string, before: DocRecord, ids: string[], canWrite: () => boolean,
) {
  let proposal: DocumentRelations | undefined;
  try {
    proposal = await port.read(dealId, before);
  } catch (error) {
    return recordMiss(port, dealId, before, error, canWrite);
  }
  if (!proposal || !canWrite()) return false;
  port.relate(dealId, before.docId, proposal, proposal.comparison?.revised === null ? ids : undefined);
  return true;
}

export function relationRounds(port: RelationPort) {
  async function readOne(dealId: string, before: DocRecord, probe: boolean) {
    const id = before.docId;
    const expected = state(before);
    const currentRecords = () => port.records(dealId);
    const canWrite = (records = currentRecords()) => {
      if (port.stopped(dealId)) return false;
      const current = records.find(({ docId }) => docId === id);
      if (!current || current.summary === undefined || state(current) !== expected) return false;
      const due = port.decision(dealId, current);
      return due.state === (probe ? 'exhausted' : 'ready');
    };
    await port.claimed(dealId, id, async () => {
      if (port.stopped(dealId)) return;
      const records = currentRecords();
      if (!canWrite(records)) return;
      const visible = new Set(records.map(({ docId }) => docId));
      if (before.relations && (!before.relationAttempt || probe) && !hasNewRelationEvidence(before, visible)) return;
      await readClaimed(port, dealId, before, [...visible].sort(), canWrite);
    });
  }

  return async (dealId: string, requested: string[], probes: ReadonlySet<string>) => {
    const records = port.records(dealId);
    const byId = new Map(records.map((record) => [record.docId, record]));
    for (const id of requested) {
      if (port.stopped(dealId)) break;
      const record = byId.get(id);
      if (!record || (record.relations && record.relations.comparison?.revised !== null)) continue;
      await readOne(dealId, record, probes.has(id));
    }
  };
}
