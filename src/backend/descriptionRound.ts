/**
 * A description round's queue (see `describeSoon` in ai.ts), described a group at a time: the documents of a group
 * that still need a description, and that no other PC is describing, are claimed, described at once, and let go of
 * once every one has settled. What it needs from the AI backend comes in as a `DescriptionPort`.
 */
import { control } from '../control';
import type { DocRecord, Review } from './documents';
import { noted } from '../ports/errorNotes';

/** the claim that keeps two PCs from describing one document at once */
export const descriptionClaim = (docId: string) => `describe:${docId}`;

/** What describing a group needs from the AI backend. */
export interface DescriptionPort {
  /** the deal's document records as they stand now */
  records(dealId: string): DocRecord[];
  /** whether PCs share the deal's check log, so a document is claimed before it is described */
  shared(): boolean;
  /** the claims another PC holds among these keys */
  claimedElsewhere(dealId: string, keys: string[]): Promise<Map<string, string>>;
  claim(dealId: string, keys: string[]): Promise<void>;
  release(dealId: string, keys: string[]): Promise<void>;
  /** sends a document to the model service: its file id, if any */
  send(dealId: string, docId: string): Promise<string | undefined>;
  /** what a sent document is, said by the model; null when its reply cannot be used */
  review(dealId: string, rec: DocRecord, fileId: string): Promise<Review | null>;
  /** keeps a document's description */
  describe(dealId: string, docId: string, review: Review): void;
  /** counts one more failed try to describe a document */
  missed(dealId: string, docId: string, was?: DocRecord): void;
  /** whether a failure is the model service not being reached */
  unreachable(e: unknown): boolean;
  /** keeps a failure in the failure log */
  keptFailure(what: string, docId: string, e: unknown): void;
}

/**
 * Describes the queued documents `limits.describeAtOnce` at a time, taking them off the queue. `settled` is told of
 * each document whose group has settled. A group that stops the round ends it, and what is left of the queue is
 * settled with it.
 */
export async function describeQueue(
  port: DescriptionPort, dealId: string, ids: string[], settled: (id: string) => void,
) {
  while (ids.length) {
    const group = ids.splice(0, control.limits.describeAtOnce);
    try {
      await describeGroup(port, dealId, group);
      for (const id of group) settled(id);
    } catch (error) {
      noted(error, 'describing a group of documents');
      // the service cannot be reached, or a description could not be kept: stop here
      for (const id of [...group, ...ids.splice(0)]) settled(id);
      return false;
    }
  }
  return true;
}

/**
 * Describes one group: the documents no other PC is describing are claimed, described at once, and let go of once
 * every one has settled, described or not, so a failure never leaves this PC's claims behind. Throws the first
 * failure that stops the round (the service cannot be reached, or a description could not be kept).
 */
async function describeGroup(port: DescriptionPort, dealId: string, group: string[]) {
  const at = new Map(port.records(dealId).map((r) => [r.docId, r]));
  // another PC may have described it meanwhile
  const open = group.filter((id) => at.get(id) && at.get(id)!.summary === undefined);
  // and another PC may be describing it now: it is left to that PC, and asked about again the next time it is read
  const elsewhere = port.shared()
    ? await port.claimedElsewhere(dealId, open.map(descriptionClaim)) : new Map<string, string>();
  const todo = open.filter((id) => !elsewhere.has(descriptionClaim(id)));
  if (port.shared()) await port.claim(dealId, todo.map(descriptionClaim));
  try {
    const outcomes = await Promise.allSettled(todo.map((id) => describeOne(port, dealId, at.get(id)!)));
    const stopped = outcomes.find((outcome) => outcome.status === 'rejected');
    if (stopped) throw stopped.reason;
  } finally {
    if (port.shared())
      await port.release(dealId, todo.map(descriptionClaim))
      .catch((error) => noted(error, 'releasing description claims'));
  }
}

/**
 * Describes one document of a round and keeps what was said. A document that cannot be sent or read is a failed
 * try for it alone; a service that cannot be reached throws, as it stops the round.
 */
async function describeOne(port: DescriptionPort, dealId: string, rec: DocRecord) {
  const id = rec.docId;
  // could not be sent: a failed try for this one, and no other
  const fileId = await triedForDescription(port, id, () => port.send(dealId, id));
  const r = fileId ? await triedForDescription(port, id, () => port.review(dealId, rec, fileId)) : undefined;
  if (r) port.describe(dealId, id, r);
  else port.missed(dealId, id, rec);
}

/** One step of describing a document: its failure is kept as a failed try, unless the service cannot be reached. */
async function triedForDescription<T>(
  port: DescriptionPort, id: string, step: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await step();
  } catch (e) {
    if (port.unreachable(e)) throw e;
    port.keptFailure('description', id, e);
    return undefined;
  }
}

interface SchedulePort {
  eligible(dealId: string, record: DocRecord, now: number): boolean;
  hold(dealId: string, id: string): void;
  unhold(dealId: string, id: string): void;
  canDescribe(): boolean;
  canRelate(): boolean;
  relate(dealId: string, ids: string[], tried: Set<string>, admitOnly: boolean): Promise<void>;
  start(dealId: string, work: () => Promise<void>): Promise<void>;
  now(): number;
  stopped(): boolean;
}

type Queued = { ids: string[]; relations: Set<string>; run: Promise<void> | null };

export function descriptionSchedule(describing: DescriptionPort, port: SchedulePort) {
  const waiting = new Map<string, Queued>();

  async function work(dealId: string, queue: Queued) {
    await null;
    const tried = new Set<string>();
    const settled = (id: string) => port.unhold(dealId, id);
    try {
      do {
        const complete = await describeQueue(describing, dealId, queue.ids, settled);
        const ids = [...queue.relations];
        queue.relations.clear();
        if (port.canRelate()) await port.relate(dealId, ids, tried, !complete);
      } while ((queue.ids.length || queue.relations.size) && !port.stopped());
    } finally {
      for (const id of queue.ids) settled(id);
      waiting.delete(dealId);
    }
  }

  function enqueue(dealId: string, descriptions: string[], relations: string[]) {
    const queue = waiting.get(dealId) ?? { ids: [], relations: new Set<string>(), run: null };
    waiting.set(dealId, queue);
    for (const id of descriptions) port.hold(dealId, id);
    queue.ids.push(...descriptions);
    for (const id of relations) queue.relations.add(id);
    queue.run ??= port.start(dealId, () => work(dealId, queue));
  }

  return {
    describeSoon(dealId: string, ids: string[]) {
      if (!port.canDescribe()) return;
      const records = new Map(describing.records(dealId).map((record) => [record.docId, record]));
      const now = port.now();
      const descriptions = [...new Set(ids)].filter((id) => {
        const record = records.get(id);
        return !!record && port.eligible(dealId, record, now);
      });
      // Relation reads need a description (#434). Do not start a run just for documents still resting.
      const queued = new Set(descriptions);
      const relations = port.canRelate()
        ? ids.filter((id) => queued.has(id) || records.get(id)?.summary !== undefined)
        : [];
      if (descriptions.length || relations.length) enqueue(dealId, descriptions, relations);
    },
    relateSoon(dealId: string, ids: string[]) {
      if (port.canRelate()) enqueue(dealId, [], ids);
    },
    described: (dealId: string) => waiting.get(dealId)?.run ?? Promise.resolve(),
  };
}
