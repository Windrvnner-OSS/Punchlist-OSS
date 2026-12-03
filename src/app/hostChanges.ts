import type { State } from './state';
import {
  bucketNames, type HostView, jsonValue, projectHostView, projectValue, sourceBucket, sourceStatus, statusNames,
  type ViewBuckets, viewEqual, type ViewOperation, type ViewStatus,
} from './hostView';

export type BucketChange<T> = { upserts: Record<string, T>; deletes: string[] };
export type ViewPatches = { [K in keyof ViewBuckets]?: BucketChange<ViewBuckets[K][string]> };

export type ViewEffect =
  | { kind: 'operation'; id: string; state: ViewOperation['state'] }
  | { kind: 'progress'; bucket: 'progress' | 'researching'; id: string;
      value: State['progress'][string] | State['ui']['researching'][string] | null }
  | { kind: 'renamed'; ids: Record<string, string> };

export interface ViewSnapshot {
  version: 1;
  epoch: string;
  revision: number;
  view: HostView;
}

export interface ViewChange {
  version: 1;
  epoch: string;
  from: number;
  to: number;
  buckets: ViewPatches;
  status: Partial<ViewStatus>;
  events: ViewEffect[];
}

interface ViewSource {
  get(): State;
  subscribe(listener: (state: State) => void): () => void;
  onRenamed(listener: (ids: Record<string, string>) => void): () => void;
}

export function mergeBucket<T>(bucket: Record<string, T>, patch: BucketChange<T>): Record<string, T> {
  const result = { ...bucket, ...patch.upserts };
  for (const key of patch.deletes) delete result[key];
  return result;
}

function diffBucket(name: keyof ViewBuckets, before: State, after: State, view: HostView) {
  const oldSource = sourceBucket(before, name);
  const newSource = sourceBucket(after, name);
  if (oldSource === newSource) return;
  const oldValues = view.buckets[name];
  const upserts = Object.entries(newSource).flatMap(([key, value]) => {
    if (Object.hasOwn(oldSource, key) && oldSource[key] === value) return [];
    const projected = projectValue(name, value);
    return viewEqual(oldValues[key], projected) ? [] : [[key, projected]];
  });
  const deletes = Object.keys(oldSource).filter((key) => !Object.hasOwn(newSource, key));
  if (upserts.length || deletes.length) return { upserts: Object.fromEntries(upserts), deletes };
}

function diffStatus(before: State, after: State, view: HostView): Partial<ViewStatus> {
  const oldStatus = sourceStatus(before);
  const newStatus = sourceStatus(after);
  return Object.fromEntries(statusNames.flatMap((name) => {
    if (oldStatus[name] === newStatus[name]) return [];
    const projected = jsonValue(newStatus[name]);
    return viewEqual(view.status[name], projected) ? [] : [[name, projected]];
  }));
}

function effects(view: HostView, buckets: ViewPatches): ViewEffect[] {
  const events: ViewEffect[] = [];
  for (const [id, op] of Object.entries(buckets.ops?.upserts ?? {})) {
    if (view.buckets.ops[id]?.state !== op.state) events.push({ kind: 'operation', id, state: op.state });
  }
  for (const bucket of ['progress', 'researching'] as const) {
    const patch = buckets[bucket];
    if (!patch) continue;
    for (const [id, value] of Object.entries(patch.upserts)) events.push({ kind: 'progress', bucket, id, value });
    for (const id of patch.deletes) events.push({ kind: 'progress', bucket, id, value: null });
  }
  return events;
}

export function applyViewPatch(view: HostView, buckets: ViewPatches, status: Partial<ViewStatus>): HostView {
  const changed = Object.entries(buckets).map(([name, patch]) => [
    name, mergeBucket<unknown>(view.buckets[name as keyof ViewBuckets], patch),
  ]);
  return { buckets: { ...view.buckets, ...Object.fromEntries(changed) }, status: { ...view.status, ...status } };
}

export function createHostChanges(store: ViewSource, epoch: string) {
  let source = store.get();
  let view = projectHostView(source);
  let revision = 0;
  let closed = false;
  const subscribers = new Set<(change: ViewChange) => void>();

  function publish(buckets: ViewPatches, status: Partial<ViewStatus>, events: ViewEffect[]) {
    const from = revision++;
    view = applyViewPatch(view, buckets, status);
    const change: ViewChange = { version: 1, epoch, from, to: revision, buckets, status, events };
    for (const send of subscribers) {
      try {
        send(change);
      } catch (error) {
        // #1739: A failed delivery cannot undo the receipt or interrupt delivery to another peer.
        console.error('Host view delivery failed', error);
      }
    }
  }

  const stopState = store.subscribe((state) => {
    const buckets: ViewPatches = Object.fromEntries(bucketNames.flatMap((name) => {
      const patch = diffBucket(name, source, state, view);
      return patch ? [[name, patch]] : [];
    }));
    const status = diffStatus(source, state, view);
    source = state;
    if (Object.keys(buckets).length || Object.keys(status).length) publish(buckets, status, effects(view, buckets));
  });
  const stopRenamed = store.onRenamed((ids) => publish({}, {}, [{ kind: 'renamed', ids: jsonValue(ids) }]));

  const snapshot = (): ViewSnapshot => ({ version: 1, epoch, revision, view });
  return {
    snapshot,
    attachView(send: (change: ViewChange) => void) {
      if (closed) throw new Error('The folder view has closed.');
      subscribers.add(send);
      return { snapshot: snapshot(), dispose: () => { subscribers.delete(send); } };
    },
    dispose() {
      closed = true;
      subscribers.clear();
      stopState();
      stopRenamed();
    },
  };
}
