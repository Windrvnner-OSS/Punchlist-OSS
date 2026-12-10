/**
 * A description round's queue (see `describeSoon` in ai.ts), described a group at a time: the documents of a group
 * that still need a description, and that no other PC is describing, are claimed, described at once, and let go of
 * once every one has settled. What it needs from the AI backend comes in as a `DescriptionPort`.
 */
import { control } from '../control';
import type { DocRecord, Review } from './documents';
import { noted } from '../ports/errorNotes';
import { expected } from '../domain/errors';
import { SaveNotConfirmed } from './streamDelivery';
import { noteSecondary } from '../ports/secondaryErrors';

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
  describe(dealId: string, docId: string, review: Review): void | Promise<void>;
  /** counts one more failed try to describe a document */
  missed(dealId: string, docId: string, was?: DocRecord): void | Promise<void>;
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
      if (error instanceof SaveNotConfirmed) expected(error, SaveNotConfirmed);
      else noted(error, 'describing a group of documents');
      // the service cannot be reached, or a description could not be kept: stop here
      for (const id of [...group, ...ids.splice(0)]) settled(id);
      break;
    }
  }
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
  // could not be sent: a failed try for this one, and no other
  const fileId = await triedForDescription(port, id, () => port.send(dealId, id));
  const r = fileId ? await triedForDescription(port, id, () => port.review(dealId, rec, fileId)) : undefined;
  if (r) await port.describe(dealId, id, r);
  else await port.missed(dealId, id, rec);
}

/** One step of describing a document: its failure is kept as a failed try, unless the service cannot be reached. */
async function triedForDescription<T>(
  port: DescriptionPort, id: string, step: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await step();
  } catch (e) {
    if (e instanceof SaveNotConfirmed || port.unreachable(e)) throw e;
    port.keptFailure('description', id, e);
    return undefined;
  }
}
