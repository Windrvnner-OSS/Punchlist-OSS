import { samePerson } from '../domain/names';
import { selectIn, targetIn, targetKey, type MessageTarget } from './conversationMessage';
import type { Message } from './state';
import type { Store } from './store';

type Run = { actor: string | undefined; target: MessageTarget; stopping: boolean };
const activeRuns = new WeakMap<Store, Map<string, Run>>();

function runKey(key: string, target: MessageTarget) {
  return JSON.stringify([key, targetKey(target)]);
}

// #1739: Each invocation owns its Stop claim, even when Retry reuses the same run ID.
export function startConversationRun(store: Store, key: string, pending: Message) {
  const runs = activeRuns.get(store) ?? new Map<string, Run>();
  activeRuns.set(store, runs);
  const run = { actor: store.get().user?.name, target: targetIn(store, pending), stopping: false };
  runs.set(key, run);
  const current = () => activeRuns.get(store)?.get(key) === run;
  return {
    current,
    finish() {
      if (current()) runs.delete(key);
    },
  };
}

// #2100: A peer edit can hide a pending event without ending its original local run.
export function runningReply(store: Store, key: string): MessageTarget | undefined {
  const run = activeRuns.get(store)?.get(key);
  return run && liveConversationRun(store, key, run.target)?.target;
}

export function liveConversationRun(store: Store, key: string, target: MessageTarget) {
  const run = activeRuns.get(store)?.get(key);
  if (!run || !samePerson(run.actor, store.get().user?.name)) return;
  if (target.id !== run.target.id || target.version !== run.target.version) return;
  if (target.version || selectIn(store, key, target)?.state === 'pending') return run;
}

type QueuedTurn = { stop?: { reason: unknown } };
const queuedTurns = new WeakMap<Store, Map<string, QueuedTurn>>();

/**
 * #2009: an answer waiting for an earlier answer in its conversation has no run for Stop to end yet, so a stop that
 * arrives then is kept on its turn: when the turn comes, the answer asks no model. `leave` ends the wait.
 */
export function queueConversationTurn(store: Store, key: string, target: MessageTarget) {
  const turns = queuedTurns.get(store) ?? new Map<string, QueuedTurn>();
  queuedTurns.set(store, turns);
  const id = runKey(key, target);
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
export function stopQueuedTurn(store: Store, key: string, target: MessageTarget, reason: unknown) {
  const turn = queuedTurns.get(store)?.get(runKey(key, target));
  if (turn) turn.stop ??= { reason };
  return !!turn;
}
