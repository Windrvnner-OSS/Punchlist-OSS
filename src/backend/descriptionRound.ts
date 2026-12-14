/** A description round for documents queued by `describeSoon`. Each shared batch claims its documents together. */
import { control } from '../control';
import { withCallSubject } from './callTrace';
import { jobsFor } from './jobRunner';
import type { ModelGate } from './modelGate';
import type { JobRunner } from '../ports/jobs';
import { currentStopSignal } from './signInToken';
import type { ReadAttempt } from './documentReadRetry';
import type { DocRecord, Review } from './documents';
import { isStopCut } from './stopped';
import { noted } from '../ports/errorNotes';

/** the claim that keeps two PCs from describing one document at once */
export const descriptionClaim = (docId: string) => `describe:${docId}`;

/** What describing a group needs from the AI backend. */
export interface DescriptionPort {
  jobs?: JobRunner;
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
  /** Sends the document and asks the model what it is. */
  review(dealId: string, rec: DocRecord, current: () => boolean): Promise<Review | null | undefined>;
  /** keeps a document's description */
  describe(dealId: string, docId: string, review: Review): void;
  /** counts one more failed try to describe a document */
  missed(dealId: string, record: DocRecord): void;
  /** whether a failure is the model service not being reached */
  unreachable(e: unknown): boolean;
  /** keeps a failure in the failure log */
  keptFailure(what: string, docId: string, e: unknown): void;
}

// Keep the shared check log's four-document claim batches. Model job admission uses the process gate.
const CLAIM_BATCH_SIZE = 4;

/** Claim shared descriptions in groups of four and admit the descriptions through the process job queue. */
export async function describeQueue(
  port: DescriptionPort, dealId: string, ids: string[], settled: (ids: string[]) => void,
) {
  const shared = port.shared();
  const width = shared ? Math.ceil(control.limits.modelAtOnce / CLAIM_BATCH_SIZE) * CLAIM_BATCH_SIZE : ids.length;
  while (ids.length) {
    const group = ids.splice(0, width);
    const round = new DescriptionGroup(group, settled);
    try {
      const records = openDescriptions(port, dealId, group);
      if (shared) await describeShared(port, dealId, records, round);
      else await describeJobs(port, dealId, records, round);
    } catch (error) {
      noted(error, 'describing a group of documents');
      round.failed = true;
    }
    round.finish();
    if (round.failed) {
      settled(ids.splice(0));
      return false;
    }
  }
  return true;
}

function openDescriptions(port: DescriptionPort, dealId: string, ids: string[]) {
  const records = new Map(port.records(dealId).map((record) => [record.docId, record]));
  return ids.flatMap((id) => {
    const record = records.get(id);
    return record && record.summary === undefined ? [record] : [];
  });
}

/** Publish finished reads while their peers drain. The last read is published after shared claims are released. */
class DescriptionGroup {
  private readonly pending: Set<string>;
  private readonly errors = new Map<number, unknown>();
  private last?: string;
  failed = false;

  constructor(ids: string[], private readonly settled: (ids: string[]) => void) {
    this.pending = new Set(ids);
  }

  read(id: string, last: boolean) {
    if (last) {
      this.last = id;
    } else {
      this.pending.delete(id);
      this.settled([id]);
    }
  }

  fail(index: number, error: unknown) {
    this.failed = true;
    this.errors.set(index, error);
  }

  finish() {
    if (this.last !== undefined) {
      this.pending.delete(this.last);
      this.settled([this.last]);
    }
    for (const [, error] of [...this.errors].sort(([first], [second]) => first - second)) {
      noted(error, 'describing a group of documents');
    }
    if (this.pending.size) this.settled([...this.pending]);
  }
}

async function describeShared(
  port: DescriptionPort, dealId: string, records: DocRecord[], round: DescriptionGroup,
) {
  const claims: string[][] = [];
  const available: DocRecord[] = [];
  try {
    for (let index = 0; index < records.length; index += CLAIM_BATCH_SIZE) {
      const batch = records.slice(index, index + CLAIM_BATCH_SIZE);
      const occupied = await port.claimedElsewhere(dealId, batch.map(({ docId }) => descriptionClaim(docId)));
      const free = batch.filter(({ docId }) => !occupied.has(descriptionClaim(docId)));
      if (!free.length) continue;
      const keys = free.map(({ docId }) => descriptionClaim(docId));
      await port.claim(dealId, keys);
      claims.push(keys);
      available.push(...free);
    }
    await describeJobs(port, dealId, available, round);
  } finally {
    for (const keys of claims) {
      await port.release(dealId, keys).catch((error) => noted(error, 'releasing description claims'));
    }
  }
}

async function describeJobs(
  port: DescriptionPort, dealId: string, records: DocRecord[], round: DescriptionGroup,
) {
  const stop = currentStopSignal();
  const failed = new AbortController();
  const admission = stop ? AbortSignal.any([stop, failed.signal]) : failed.signal;
  let remaining = records.length;
  await (port.jobs ?? jobsFor()).map(records, async (record, index) => {
    try {
      await withCallSubject(record.docId, 'describe', () => describeOne(port, dealId, record));
      round.read(record.docId, remaining === 1);
    } catch (error) {
      round.fail(index, error);
      failed.abort(error);
    } finally {
      remaining--;
    }
  }, admission, 0).catch((error) => {
    if (!failed.signal.aborted || !isStopCut(error)) throw error;
    noted(error, 'stopping description job admission');
  });
}

/** Use the same per-PC admission queue for description work and other model jobs. */
export function descriptionPort(gate: ModelGate | undefined, port: Omit<DescriptionPort, 'jobs'>): DescriptionPort {
  return { jobs: jobsFor(gate), ...port };
}

/**
 * Describes one document of a round and keeps what was said. An unreadable reply counts as a failed try.
 * An unavailable source stays queued for a PC that can read it. A service failure stops the round.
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
  let review: Review | null | undefined;
  try {
    review = await port.review(dealId, rec, current);
  } catch (error) {
    if (port.unreachable(error) || isStopCut(error)) throw error;
    if (port.missing(error)) return;
    port.keptFailure('description', id, error);
    review = null;
  }
  if (review === undefined || !current()) return;
  if (review) port.describe(dealId, id, review);
  else port.missed(dealId, rec);
}

interface SchedulePort {
  hold(dealId: string, id: string): void;
  unhold(dealId: string, id: string): void;
  next(dealId: string): void;
  start(dealId: string, work: () => Promise<void>): Promise<void>;
  stopped(): boolean;
}

type Queued = { ids: string[]; run?: Promise<void> };

export function descriptionSchedule(describing: DescriptionPort, port: SchedulePort) {
  const waiting = new Map<string, Queued>();

  function release(dealId: string, ids: string[]) {
    for (const id of ids) port.unhold(dealId, id);
  }

  async function work(dealId: string, queue: Queued) {
    await null;
    try {
      while (queue.ids.length && !port.stopped()) {
        const complete = await describeQueue(describing, dealId, queue.ids, (ids) => {
          release(dealId, ids);
          port.next(dealId);
        });
        if (!complete || port.stopped()) break;
      }
    } finally {
      release(dealId, queue.ids);
      waiting.delete(dealId);
      port.next(dealId);
    }
  }

  function enqueue(dealId: string, descriptions: string[]) {
    const queue: Queued = waiting.get(dealId) ?? { ids: [] };
    waiting.set(dealId, queue);
    for (const id of descriptions) port.hold(dealId, id);
    queue.ids.push(...descriptions);
    queue.run ??= port.start(dealId, () => work(dealId, queue));
  }

  return { enqueue, running: (dealId: string) => waiting.get(dealId)?.run };
}
