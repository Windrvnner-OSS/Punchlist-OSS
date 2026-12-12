import { chained, expected } from '../domain/errors';
import { fail, ok, type Failure, type Result } from '../domain/result';
import { type Batch, pairedBatchesOf, sameDoc, splitBatch } from './agentBatches';
import { failure } from './aiFailure';
import type { AgentKit, Sent } from './agentKit';
import type { DocRecord } from './documents';
import { modelProse } from './lenient';
import { isTooLong } from './limits';
import { isStopCut } from './stopped';
import {
  keepRangeAnswer, parseRangeRequests, rangeRefusal, readRequestedRanges, withRangeCoverage,
} from './rangeRequests';
import { docHandle } from './recordIds';
import { hasUnshownWorkbookRows } from './workbookReads';

type Reply = Record<string, unknown>;
type FirstRead = { dealId: string; recs: DocRecord[]; left: string[] };
const notesOnlyBatch: Batch = { first: 0, last: 0, recs: [], units: [] };

type ReadMore = { added: Sent[]; kept: Sent[] };
export type EarlierRead = { reply: Reply; sent: Sent[]; notes?: string[] };
type RangeReading = { prepare: NonNullable<AgentKit['prepareWorkbook']>; spansDeals: boolean };
type ReadState = {
  pending: Batch[]; leftOver: Map<string, string[]>; read: Sent[]; continued: boolean;
};
type ReadRounds<T extends EarlierRead> = {
  first: () => Promise<FirstRead[]>;
  cleanDrafts: (dealId: string) => Map<string, DocRecord>;
  width: number;
  ranges?: RangeReading;
  ask: (sent: Sent[], round: number, earlier?: EarlierRead) => Promise<Result<Reply | null>>;
  accept: (reply: Reply, sent: Sent[]) => Result<T>;
  unusable: () => Result<never>;
  followUp: (sent: Sent[], leftOver: Map<string, string[]>, need: string[]) => Promise<ReadMore>;
  trace: (added: Sent[], need: string[]) => void;
  page: boolean;
  refusedPageUnit?: (error: Error) => void;
  required: boolean;
  unreadName?: (doc: Sent) => string;
};

/** A later projection carries the earlier ranges as well as the newly shown rows. */
export function addReadSources(records: Sent[], sources: Sent[]) {
  for (const source of sources) {
    const index = records.findIndex((record) => sameDoc(record, source));
    if (index < 0) records.push(source);
    else if (source.workbook) records[index] = source;
  }
}

function queueRecords<T extends EarlierRead>(state: ReadState, input: ReadRounds<T>, records: Sent[]) {
  const unique: Sent[] = [];
  addReadSources(unique, records);
  state.pending.push(...pairedBatchesOf(unique, input.cleanDrafts, input.width));
  state.continued ||= state.pending.length > 1;
}

async function startReading<T extends EarlierRead>(input: ReadRounds<T>) {
  const state: ReadState = { pending: [], leftOver: new Map(), read: [], continued: false };
  try {
    const records: Sent[] = [];
    for (const { dealId, recs, left } of await input.first()) {
      records.push(...recs.map((rec) => ({ dealId, rec })));
      state.leftOver.set(dealId, left);
    }
    queueRecords(state, input, records);
    return ok(state);
  } catch (error) {
    return failure(error, 'The documents could not be read');
  }
}

function unreadNames(
  batch: Batch, pending: Batch[] = [], name = ({ rec }: Sent) => rec.name,
): string {
  const unread: Sent[] = [];
  for (const unreadBatch of [batch, ...pending]) addReadSources(unread, unreadBatch.recs);
  return unread.map(name).join(', ');
}

function failedRound(
  error: Failure, state: ReadState, batch: Batch, notes: string[] = [], name?: (doc: Sent) => string,
): Result<never> {
  // #450: A spend cap is a service outage, not a refusal of the documents.
  if (error.kind === 'unreachable' && error.reason === 'quota') return fail(error);
  const unread = unreadNames(batch, state.pending, name);
  const names = [...notes, ...(unread ? [`Unread documents: ${unread}`] : [])].join('\n');
  if (!names) return fail(error);
  switch (error.kind) {
    case 'failed':
    case 'unreachable':
    case 'invalid':
    case 'rejected':
      return fail({ ...error, cause: error.cause ? `${error.cause}\n${names}` : names });
    default:
      return fail({ ...error, message: `${error.message}\n${names}` });
  }
}

/** #451: Split by unit and put the second half ahead of the rest of the queue. */
function narrowOrFail<T extends EarlierRead>(
  input: ReadRounds<T>, state: ReadState, batch: Batch, error: unknown,
): Result<Batch | null> {
  const tooLong = isTooLong(error);
  if ((input.required && tooLong) || (input.page && isStopCut(error))) {
    throw chained(unreadNames(batch, state.pending, input.unreadName), error);
  }
  if (!tooLong) {
    const failed = failure(error, 'The documents could not be read');
    return failed.ok ? failed : failedRound(failed.error, state, batch, [], input.unreadName);
  }
  const [first, rest] = splitBatch(batch);
  if (!first || !rest || first.recs.length >= batch.recs.length) {
    return unreadUnit(input, state, batch, error);
  }
  expected(error, 'toolong');
  state.pending.unshift(rest);
  state.continued = true;
  return ok(first);
}

/** #1102: A page can answer from the other units and name the unit it could not open. */
function unreadUnit<T extends EarlierRead>(
  input: ReadRounds<T>, state: ReadState, batch: Batch, error: unknown,
): Result<null> {
  if (input.page && input.refusedPageUnit && (state.pending.length || state.read.length)) {
    input.refusedPageUnit(chained(unreadNames(batch, [], input.unreadName), error));
    return ok(null);
  }
  const unread = unreadNames(batch, state.pending, input.unreadName);
  return failure(chained(unread, error), 'The documents could not be read');
}

async function readTurn<T extends EarlierRead>(
  input: ReadRounds<T>, state: ReadState, batch: Batch, round: number, earlier?: EarlierRead,
): Promise<Result<Reply | undefined>> {
  for (;;) {
    try {
      return await askReadBatch(input, state, batch, round, earlier);
    } catch (error) {
      const refused = refusedRangeRound(batch, earlier, error);
      if (refused) {
        earlier = refused;
        batch = notesOnlyBatch;
        continue;
      }
      const notes = earlier?.notes;
      const reason = notes?.length ? chained(notes.join('\n'), error) : error;
      const narrower = narrowOrFail(input, state, batch, reason);
      if (!narrower.ok) return narrower;
      if (!narrower.value) return ok(undefined);
      batch = narrower.value;
    }
  }
}

async function askReadBatch<T extends EarlierRead>(
  input: ReadRounds<T>, state: ReadState, batch: Batch, round: number, earlier?: EarlierRead,
): Promise<Result<Reply>> {
  const sent = batch.recs.map((doc) => withRangeCoverage(doc, state.read));
  const asked = await input.ask(sent, round, earlier);
  if (!asked.ok) return failedRound(asked.error, state, batch, earlier?.notes, input.unreadName);
  if (!asked.value) return unusableRound(input, state, batch, earlier?.notes);
  if (!state.continued) state.read.length = 0;
  addReadSources(state.read, sent);
  return ok(asked.value);
}

function refusedRangeRound(batch: Batch, earlier: EarlierRead | undefined, error: unknown): EarlierRead | undefined {
  if (!earlier) return;
  const refused = rangeRefusal(batch.recs[0], error);
  if (refused) return { ...earlier, notes: [...(earlier.notes ?? []), refused] };
}

function unusableRound<T extends EarlierRead>(input: ReadRounds<T>, state: ReadState, batch: Batch, notes?: string[]) {
  const unusable = input.unusable();
  return unusable.ok ? unusable : failedRound(unusable.error, state, batch, notes, input.unreadName);
}

async function extendReading<T extends EarlierRead>(
  state: ReadState, input: ReadRounds<T>, need: string[],
) {
  if (state.pending.length || !need.length) return ok(undefined);
  try {
    const more = await input.followUp(state.read, state.leftOver, need);
    if (more.added.length) {
      input.trace(more.added, need);
      // A continuation adds evidence to an existing source without reattaching its earlier page.
      state.continued ||= more.added.some((doc) => state.read.some((read) => sameDoc(doc, read)));
      queueRecords(state, input, state.continued ? more.added : [...more.kept, ...more.added]);
    }
    need.length = 0;
    return ok(undefined);
  } catch (error) {
    return failure(error, 'The documents could not be read');
  }
}

function firstNeed(reply: Reply, state: ReadState, page: boolean): string[] {
  return !page || state.read.some(hasUnshownWorkbookRows) ? modelProse(reply, 'need') : [];
}

async function extendRanges<T extends EarlierRead>(
  state: ReadState, input: ReadRounds<T>, reply: Reply, handled: Set<string>,
): Promise<string[]> {
  if (!input.ranges) return [];
  const { prepare, spansDeals } = input.ranges;
  const resolve = (handle: string) => state.read.find((doc) => docHandle(doc, spansDeals) === handle);
  const { added, notes } = await readRequestedRanges(parseRangeRequests(reply), resolve, prepare, state.read, handled);
  if (added.length || notes.length) state.continued = true;
  // Each page has its own attachment and may be for the same workbook as another page in this reply.
  const pages = added.flatMap((doc) => pairedBatchesOf([doc], input.cleanDrafts, input.width));
  if (pages.length) state.pending.unshift(...pages);
  else if (notes.length) state.pending.unshift(notesOnlyBatch);
  return notes;
}

/** Read queued batches and requested ranges, with one missing-document search if the first reply asks. */
export async function readDocumentRounds<T extends EarlierRead>(input: ReadRounds<T>) {
  const started = await startReading(input);
  if (!started.ok) return started;
  const state = started.value;
  const handled = new Set<string>();
  let previous: Reply | undefined;
  let need: string[] = [];
  let notes: string[] = [];
  let round = 1;
  for (let batch = state.pending.shift(); batch; batch = state.pending.shift()) {
    const earlier = state.continued && previous ? { reply: previous, sent: state.read, notes } : undefined;
    const asked = await readTurn(input, state, batch, round, earlier);
    if (!asked.ok) return asked;
    if (!asked.value) continue;
    previous = keepRangeAnswer(asked.value, previous);
    if (round === 1) need = firstNeed(asked.value, state, input.page);
    round++;
    notes = await extendRanges(state, input, asked.value, handled);
    const more = await extendReading(state, input, need);
    if (!more.ok) return more;
  }
  return input.accept(previous ?? {}, state.read);
}
