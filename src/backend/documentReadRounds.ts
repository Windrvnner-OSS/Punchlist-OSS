import { expected } from '../domain/errors';
import { fail, ok, type Result } from '../domain/result';
import { failure } from './aiFailure';
import type { Sent } from './agentKit';
import type { DocRecord } from './documents';
import { modelProse } from './lenient';
import { isTooLong } from './limits';
import { isStopCut } from './stopped';

type Reply = Record<string, unknown>;
type FirstRead = { dealId: string; recs: DocRecord[]; left: string[] };
type ReadMore = { added: Sent[]; kept: Sent[] };
type ReadState = { sent: Sent[]; leftOver: Map<string, string[]>; pool?: Sent[] };
type ReadRounds<T extends { reply: Reply; sent: Sent[] }> = {
  first: () => Promise<FirstRead[]>;
  withClean: (dealId: string, records: DocRecord[]) => DocRecord[];
  ask: (sent: Sent[], round: number) => Promise<Result<Reply | null>>;
  accept: (reply: Reply, sent: Sent[]) => Result<T>;
  unusable: () => Result<never>;
  followUp: (sent: Sent[], leftOver: Map<string, string[]>, need: string[]) => Promise<ReadMore>;
  trace: (added: Sent[], need: string[]) => void;
  page: boolean;
  required: boolean;
};

function addRecords(state: ReadState, sources: Sent[]) {
  for (const source of sources) {
    const used = state.sent.some(({ dealId, rec }) =>
      source.dealId === dealId && source.rec.docId === rec.docId);
    if (!used) state.sent.push(source);
  }
}

async function startReading<T extends { reply: Reply; sent: Sent[] }>(input: ReadRounds<T>) {
  const state: ReadState = { sent: [], leftOver: new Map() };
  try {
    for (const { dealId, recs, left } of await input.first()) {
      addRecords(state, input.withClean(dealId, recs).map((rec) => ({ dealId, rec })));
      state.leftOver.set(dealId, left);
    }
    return ok(state);
  } catch (error) {
    return failure(error, 'The documents could not be read');
  }
}

/** Only optional evidence can be left out to fit a service refusal. */
function retryNarrower(state: ReadState): boolean {
  const { sent } = state;
  if (sent.length > 1) {
    state.pool ??= [...sent];
    sent.splice(Math.ceil(sent.length / 2));
    return true;
  }
  if (!sent.length || !state.pool) return false;
  state.pool = state.pool.filter((source) => source !== sent[0]);
  if (!state.pool.length) return false;
  sent.splice(0, sent.length, ...state.pool);
  return true;
}

async function readTurn<T extends { reply: Reply; sent: Sent[] }>(
  input: ReadRounds<T>, state: ReadState, round: number,
) {
  for (;;) {
    try {
      return await input.ask(state.sent, round);
    } catch (error) {
      const tooLong = isTooLong(error);
      if ((input.page && isStopCut(error)) || (input.required && tooLong)) throw error;
      if (!tooLong || !retryNarrower(state)) return failure(error, 'The documents could not be read');
      expected(error, 'toolong');
    }
  }
}

async function extendReading<T extends { reply: Reply; sent: Sent[] }>(
  state: ReadState, input: ReadRounds<T>, need: string[],
) {
  const more = await input.followUp(state.sent, state.leftOver, need)
    .catch((error: unknown) => failure(error, 'The documents could not be read'));
  if ('ok' in more) return more;
  if (!more.added.length) return ok(false);
  input.trace(more.added, need);
  state.sent.length = 0;
  for (const { dealId, rec } of [...more.kept, ...more.added]) {
    addRecords(state, input.withClean(dealId, [rec]).map((doc) => ({ dealId, rec: doc })));
  }
  return ok(true);
}

/** A second round reads what the first reply still needs. Pages are read once. */
export async function readDocumentRounds<T extends { reply: Reply; sent: Sent[] }>(input: ReadRounds<T>) {
  const started = await startReading(input);
  if (!started.ok) return started;
  const state = started.value;
  if (!state.sent.length) return ok({ reply: {}, sent: state.sent });
  for (let round = 1; ; round++) {
    const asked = await readTurn(input, state, round);
    if (!asked.ok) return fail(asked.error);
    const reply = asked.value;
    if (!reply) return input.unusable();
    const need = modelProse(reply, 'need');
    if (round > 1 || !need.length || input.page) return input.accept(reply, state.sent);
    const more = await extendReading(state, input, need);
    if (!more.ok) return more;
    if (!more.value) return input.accept(reply, state.sent);
  }
}
