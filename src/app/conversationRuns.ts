import { samePerson } from '../domain/names';
import type { Message } from './state';
import type { Store } from './store';
import { storeMap } from './storeMap';

type Run = { actor: string | undefined; pending: Message; stopping: boolean };
const activeRuns = storeMap<Run>();

function runKey(key: string, messageId: string) {
  return JSON.stringify([key, messageId]);
}

// #1739: Each invocation owns its Stop claim, even when Retry reuses the same run ID.
export function startConversationRun(store: Store, key: string, pending: Message) {
  const runs = activeRuns(store);
  const id = runKey(key, pending.id);
  const run = { actor: store.get().user?.name, pending, stopping: false };
  runs.set(id, run);
  const current = () => runs.get(id) === run;
  return {
    current,
    finish() {
      if (current()) runs.delete(id);
    },
  };
}

export function liveConversationRun(store: Store, key: string, messageId: string) {
  const run = activeRuns(store).get(runKey(key, messageId));
  if (!samePerson(run?.actor, store.get().user?.name)) return;
  if (run && store.get().threads[key]?.includes(run.pending)) return run;
}

type QueuedTurn = { stop?: { reason: unknown } };
const queuedTurns = storeMap<QueuedTurn>();

/**
 * #2009: an answer waiting for an earlier answer in its conversation has no run for Stop to end yet, so a stop that
 * arrives then is kept on its turn: when the turn comes, the answer asks no model. `leave` ends the wait.
 */
export function queueConversationTurn(store: Store, key: string, messageId: string) {
  const turns = queuedTurns(store);
  const id = runKey(key, messageId);
  const turn: QueuedTurn = {};
  turns.set(id, turn);
  return {
    turn,
    leave() {
      if (turns.get(id) === turn) turns.delete(id);
    },
  };
}

/** Keeps a stop on the answer if it is still waiting for its turn, and says whether it was (#2009). */
export function stopQueuedTurn(store: Store, key: string, messageId: string, reason: unknown) {
  const turn = queuedTurns(store).get(runKey(key, messageId));
  if (turn) turn.stop ??= { reason };
  return !!turn;
}
