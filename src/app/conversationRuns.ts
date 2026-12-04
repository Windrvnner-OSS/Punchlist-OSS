import { samePerson } from '../domain/names';
import type { Message } from './state';
import type { Store } from './store';

type Run = { actor: string | undefined; pending: Message; stopping: boolean };
const activeRuns = new WeakMap<Store, Map<string, Run>>();

function runKey(key: string, messageId: string) {
  return JSON.stringify([key, messageId]);
}

// #1739: Each invocation owns its Stop claim, even when Retry reuses the same run ID.
export function startConversationRun(store: Store, key: string, pending: Message) {
  const runs = activeRuns.get(store) ?? new Map<string, Run>();
  activeRuns.set(store, runs);
  const id = runKey(key, pending.id);
  const run = { actor: store.get().user?.name, pending, stopping: false };
  runs.set(id, run);
  const current = () => activeRuns.get(store)?.get(id) === run;
  return {
    current,
    finish() {
      if (current()) runs.delete(id);
    },
  };
}

export function liveConversationRun(store: Store, key: string, messageId: string) {
  const run = activeRuns.get(store)?.get(runKey(key, messageId));
  if (!samePerson(run?.actor, store.get().user?.name)) return;
  if (run && store.get().threads[key]?.includes(run.pending)) return run;
}
