import { fail, failedAs, ok, type Result } from '../domain/result';
import type { LocalStore } from '../ports';
import type { LocalChange, LocalReceipt, LocalSnapshot } from '../ports/localState';
import type { BridgeApi } from './bridge';

const refused = () => fail({ kind: 'failed', message: 'The window data could not be read' });

/** Subscribe before the snapshot so a client never misses a write made while it connects. */
export async function connectWindowLocal(api: BridgeApi): Promise<Result<LocalStore>> {
  const pending: LocalChange[] = [];
  let receive = (change: LocalChange): void => { pending.push(change); };
  let stop: (() => void) | undefined;
  try {
    stop = api.on('local', (change) => receive(change as LocalChange));
    const snapshot = await api.call('local', 'snapshot', []) as Result<LocalSnapshot>;
    if (!snapshot?.ok) {
      return snapshot?.ok === false ? snapshot : refused();
    }
    const local = localClient(api, snapshot.value);
    for (const change of pending) local.receive(change);
    receive = local.receive;
    stop = undefined;
    return ok(local.store);
  } catch (error) {
    return failedAs('unreachable', 'The window data could not be read', error);
  } finally {
    try {
      stop?.();
    } catch {
      // Cleanup cannot replace the snapshot failure.
    }
  }
}

function localClient(api: BridgeApi, snapshot: LocalSnapshot) {
  const values = new Map(Object.entries(snapshot.values));
  const revisions = new Map<string, number>();
  const watchers = new Set<(key: string) => void>();
  const read = (key: string) => values.get(key) ?? null;
  const seen = (key: string) => revisions.get(key) ?? snapshot.revision;
  const receive = ({ key, revision, value }: LocalChange) => {
    if (revision <= seen(key)) return;
    revisions.set(key, revision);
    values.set(key, value);
    for (const watch of watchers) watch(key);
  };

  function put(key: string, value: unknown, revision?: number): Result<LocalReceipt> {
    try {
      const saved = api.persist('local', 'put', [key, value, revision]) as Result<LocalReceipt>;
      if (saved.ok) receive(saved.value.change);
      return saved;
    } catch (error) {
      return failedAs('unreachable', 'The window data could not be saved', error);
    }
  }

  const store: LocalStore = {
    read,
    write(key, value) {
      const saved = put(key, value);
      return saved.ok ? ok(undefined) : saved;
    },
    update(key, change) {
      for (;;) {
        const revision = seen(key);
        const value = change(read(key));
        const saved = put(key, value, revision);
        if (!saved.ok) return saved;
        if (!saved.value.stale) return ok(value);
      }
    },
    watch(watch) {
      watchers.add(watch);
      return () => { watchers.delete(watch); };
    },
  };
  return { store, receive };
}
