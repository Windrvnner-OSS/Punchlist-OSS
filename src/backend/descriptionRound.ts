/**
 * A description round's queue (see `describeSoon` in ai.ts), described a group at a time: the documents of a group
 * that still need a description, and that no other PC is describing, are claimed, described at once, and let go of
 * once every one has settled. What it needs from the AI backend comes in as a `DescriptionPort`.
 */
import { control } from '../control';
import type { ReadAttempt } from './documentReadRetry';
import type { DocRecord, Review } from './documents';
import { isStopCut } from './stopped';
import { noted } from '../ports/errorNotes';
import { noteSecondary } from '../ports/secondaryErrors';

/** the claim that keeps two PCs from describing one document at once */
export const descriptionClaim = (docId: string) => `describe:${docId}`;

/** What describing a group needs from the AI backend. */
export interface DescriptionPort {
  /** the deal's document records as they stand now */
  records(dealId: string): DocRecord[];
  /** whether PCs share the deal's check log, so a document is claimed before it is described */
  shared(): boolean;
  attempt(dealId: string, record: DocRecord): ReadAttempt | undefined;
  ready(dealId: string, record: DocRecord): boolean;
  missing(error: unknown): boolean;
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
  missed(dealId: string, record: DocRecord): void;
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
  port: DescriptionPort, dealId: string, ids: string[], settled: (ids: string[]) => void,
) {
  while (ids.length) {
    const group = ids.splice(0, control.limits.describeAtOnce);
    try {
      await describeGroup(port, dealId, group);
      settled(group);
    } catch (error) {
      noted(error, 'describing a group of documents');
      // the service cannot be reached, or a description could not be kept: stop here
      settled([...group, ...ids.splice(0)]);
      return false;
    }
  }
  return true;
}

/**
 * Describes one group: the documents no other PC is describing are claimed, described at once, and let go of once
 * every one has settled, described or not, so a failure never leaves this PC's claims behind. Throws the first
 * failure in input order that stops the round (the service cannot be reached, or a description could not be kept).
 * Other failures are noted, except for Stop cuts, which `noted` skips.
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
    const failures = outcomes.filter((outcome) => outcome.status === 'rejected');
    const [primary, ...secondary] = failures;
    if (primary) {
      noteSecondary(secondary.map((outcome) => outcome.reason), 'describing other documents in the group');
      throw primary.reason;
    }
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
  const attempt = port.attempt(dealId, rec);
  const current = () => {
    const record = port.records(dealId).find(({ docId }) => docId === id);
    if (!record || record.hash !== rec.hash || record.summary !== undefined || !port.ready(dealId, record)) {
      return false;
    }
    const latest = port.attempt(dealId, record);
    return latest?.tries === attempt?.tries && latest?.at === attempt?.at;
  };
  if (!current()) return;
  let review: Review | null;
  try {
    const fileId = await port.send(dealId, id);
    if (!fileId || !current()) return;
    review = await port.review(dealId, rec, fileId);
  } catch (error) {
    if (port.unreachable(error) || isStopCut(error)) throw error;
    if (port.missing(error)) return;
    port.keptFailure('description', id, error);
    review = null;
  }
  if (!current()) return;
  if (review) port.describe(dealId, id, review);
  else port.missed(dealId, rec);
}

interface SchedulePort {
  hold(dealId: string, id: string): void;
  unhold(dealId: string, id: string): void;
  next(dealId: string, ids: string[]): void;
  relate(dealId: string, ids: string[], probes: ReadonlySet<string>): Promise<void>;
  start(dealId: string, work: () => Promise<void>): Promise<void>;
  stopped(): boolean;
}

type Queued = { ids: string[]; relations: Set<string>; probes: Set<string>; run?: Promise<void> };

export function descriptionSchedule(describing: DescriptionPort, port: SchedulePort) {
  const waiting = new Map<string, Queued>();

  function release(dealId: string, ids: string[]) {
    for (const id of ids) port.unhold(dealId, id);
  }

  async function work(dealId: string, queue: Queued) {
    await null;
    try {
      while ((queue.ids.length || queue.relations.size) && !port.stopped()) {
        const complete = await describeQueue(describing, dealId, queue.ids, (ids) => {
          release(dealId, ids);
          port.next(dealId, ids);
        });
        if (!complete || port.stopped()) break;
        const ids = [...queue.relations];
        const probes = new Set(queue.probes);
        queue.relations.clear();
        queue.probes.clear();
        try {
          await port.relate(dealId, ids, probes);
        } finally {
          release(dealId, ids);
          port.next(dealId, []);
        }
      }
    } finally {
      release(dealId, [...queue.ids, ...queue.relations]);
      waiting.delete(dealId);
      port.next(dealId, []);
    }
  }

  function enqueue(dealId: string, descriptions: string[], relations: string[], probes: ReadonlySet<string>) {
    const queue: Queued = waiting.get(dealId) ?? { ids: [], relations: new Set(), probes: new Set() };
    waiting.set(dealId, queue);
    for (const id of [...descriptions, ...relations]) port.hold(dealId, id);
    queue.ids.push(...descriptions);
    for (const id of relations) queue.relations.add(id);
    for (const id of probes) queue.probes.add(id);
    queue.run ??= port.start(dealId, () => work(dealId, queue));
  }

  return { enqueue, running: (dealId: string) => waiting.get(dealId)?.run };
}
