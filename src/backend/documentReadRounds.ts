import { chained, expected } from '../domain/errors';
import { fail, ok, type Failure, type Result } from '../domain/result';
import { type Batch, pairedBatchesOf, sameDoc, splitBatch } from './agentBatches';
import { failure } from './aiFailure';
import type { Sent } from './agentKit';
import type { DocRecord } from './documents';
import { modelProse } from './lenient';
import { isTooLong } from './limits';
import { isStopCut } from './stopped';

type Reply = Record<string, unknown>;
type FirstRead = { dealId: string; recs: DocRecord[]; left: string[] };
type ReadMore = { added: Sent[]; kept: Sent[] };
type EarlierRead = { reply: Reply; sent: Sent[] };
type ReadState = { pending: Batch[]; leftOver: Map<string, string[]>; read: Sent[]; continued: boolean };
type ReadRounds<T extends EarlierRead> = {
  first: () => Promise<FirstRead[]>;
  cleanDrafts: (dealId: string) => Map<string, DocRecord>;
  width: number;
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

function addRecords(records: Sent[], sources: Sent[]) {
  for (const source of sources) {
    if (!records.some((record) => sameDoc(record, source))) records.push(source);
  }
}

function queueRecords<T extends EarlierRead>(state: ReadState, input: ReadRounds<T>, records: Sent[]) {
  const unique: Sent[] = [];
  addRecords(unique, records);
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
  for (const unreadBatch of [batch, ...pending]) addRecords(unread, unreadBatch.recs);
  return unread.map(name).join(', ');
}

function failedRound(
  error: Failure, state: ReadState, batch: Batch, name?: (doc: Sent) => string,
): Result<never> {
  // #450: A spend cap is a service outage, not a refusal of the documents.
  if (error.kind === 'unreachable' && error.reason === 'quota') return fail(error);
  const names = `Unread documents: ${unreadNames(batch, state.pending, name)}`;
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
    return failed.ok ? failed : failedRound(failed.error, state, batch, input.unreadName);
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
    const sent = [...batch.recs];
    try {
      const asked = await input.ask(sent, round, earlier);
      if (!asked.ok) return failedRound(asked.error, state, batch, input.unreadName);
      if (!asked.value) return unusableRound(input, state, batch);
      if (!state.continued) state.read.length = 0;
      addRecords(state.read, sent);
      return ok(asked.value);
    } catch (error) {
      const narrower = narrowOrFail(input, state, batch, error);
      if (!narrower.ok) return narrower;
      if (!narrower.value) return ok(undefined);
      batch = narrower.value;
    }
  }
}

function unusableRound<T extends EarlierRead>(input: ReadRounds<T>, state: ReadState, batch: Batch) {
  const unusable = input.unusable();
  return unusable.ok ? unusable : failedRound(unusable.error, state, batch, input.unreadName);
}

async function extendReading<T extends EarlierRead>(
  state: ReadState, input: ReadRounds<T>, need: string[],
) {
  if (state.pending.length || !need.length) return ok(undefined);
  try {
    const more = await input.followUp(state.read, state.leftOver, need);
    if (more.added.length) {
      input.trace(more.added, need);
      queueRecords(state, input, state.continued ? more.added : [...more.kept, ...more.added]);
    }
    need.length = 0;
    return ok(undefined);
  } catch (error) {
    return failure(error, 'The documents could not be read');
  }
}

/** Read every queued batch, then do the ordinary follow-up search once if the first reply requested it. */
export async function readDocumentRounds<T extends EarlierRead>(input: ReadRounds<T>) {
  const started = await startReading(input);
  if (!started.ok) return started;
  const state = started.value;
  let previous: Reply | undefined;
  let need: string[] = [];
  let round = 1;
  for (let batch = state.pending.shift(); batch; batch = state.pending.shift()) {
    const earlier = state.continued && previous ? { reply: previous, sent: state.read } : undefined;
    const asked = await readTurn(input, state, batch, round, earlier);
    if (!asked.ok) return asked;
    if (!asked.value) continue;
    previous = asked.value;
    if (round === 1 && !input.page) need = modelProse(previous, 'need');
    round++;
    const more = await extendReading(state, input, need);
    if (!more.ok) return more;
  }
  return input.accept(previous ?? {}, state.read);
}
