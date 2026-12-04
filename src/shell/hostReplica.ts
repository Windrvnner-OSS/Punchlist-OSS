import { applyViewPatch, type ViewChange, type ViewSnapshot } from '../app/hostChanges';
import { activityBuckets, activityStatus, bucketNames, pickFields, recordBuckets, stateStatus,
  statusNames, viewEqual, type ViewBuckets, type ViewStatus } from '../app/hostView';
import { OperationState } from '../domain/model';
import { preferredModel } from '../app/preferredModel';
import type { State } from '../app/state';
import { bucketSchema, statusSchema } from './hostViewSchema';

export interface HostReplica {
  snapshot: ViewSnapshot;
}

export function createHostReplica(snapshot: ViewSnapshot): HostReplica {
  return { snapshot };
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function json(value: unknown, path = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if ((!Array.isArray(value) && !record(value)) || path.has(value)) return false;
  path.add(value);
  const valid = (Array.isArray(value) ? Array.from(value) : Object.values(value)).every((entry) => json(entry, path));
  path.delete(value);
  return valid;
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && Array.from(value).every((entry) => typeof entry === 'string');
}

function bucketValue(name: string, value: unknown): boolean {
  return json(value) && bucketSchema[name as keyof ViewBuckets].safeParse(value).success;
}

export function validViewEffect(value: unknown): boolean {
  if (!record(value) || !json(value)) return false;
  if (value.kind === 'renamed') {
    return record(value.ids) && Object.values(value.ids).every((id) => typeof id === 'string');
  }
  if (typeof value.id !== 'string') return false;
  if (value.kind === 'operation') {
    return OperationState.safeParse(value.state).success;
  }
  return value.kind === 'progress' && (value.bucket === 'progress' || value.bucket === 'researching')
    && (value.value === null || bucketValue(value.bucket, value.value));
}

export function validViewEffects(value: unknown): value is import('../app/hostChanges').ViewEffect[] {
  return Array.isArray(value) && Array.from(value).every(validViewEffect);
}

function validStatus(status: unknown): boolean {
  return record(status) && Object.entries(status).every(([name, value]) =>
    statusNames.some((key) => key === name) && json(value)
    && statusSchema[name as keyof ViewStatus].safeParse(value).success);
}

// #1739: These buckets are keyed by the value's own ID; activity and history use external keys.
const identityBuckets: ReadonlySet<string> = new Set([
  'deals', 'questions', 'findings', 'tombstones', 'items', 'firmList', 'members', 'conflicts', 'ops',
]);

function validBucket(name: string, bucket: unknown): bucket is Record<string, unknown> {
  return record(bucket) && Object.entries(bucket).every(([key, value]) =>
    bucketValue(name, value) && (!identityBuckets.has(name) || (record(value) && value.id === key)));
}

function validPatch(name: string, patch: unknown): boolean {
  if (!bucketNames.some((key) => key === name) || !record(patch)) return false;
  const { upserts, deletes } = patch;
  if (!validBucket(name, upserts) || !stringList(deletes) || new Set(deletes).size !== deletes.length) return false;
  return deletes.every((key) => !Object.hasOwn(upserts, key));
}

function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function validViewChange(change: unknown): change is ViewChange {
  return record(change) && change.version === 1 && typeof change.epoch === 'string'
    && revision(change.from) && revision(change.to) && change.to === change.from + 1
    && record(change.buckets) && Object.entries(change.buckets).every(([name, patch]) => validPatch(name, patch))
    && validStatus(change.status) && validViewEffects(change.events);
}

export function validViewSnapshot(snapshot: unknown): snapshot is ViewSnapshot {
  if (!record(snapshot) || snapshot.version !== 1 || typeof snapshot.epoch !== 'string'
    || !revision(snapshot.revision) || !record(snapshot.view)) return false;
  const { buckets, status } = snapshot.view;
  return record(buckets) && Object.keys(buckets).length === bucketNames.length
    && bucketNames.every((name) => validBucket(name, buckets[name]))
    && record(status) && statusNames.every((name) => Object.hasOwn(status, name)) && validStatus(status);
}

export function applyViewChange(replica: HostReplica, change: unknown): 'applied' | 'duplicate' | 'resync' {
  const current = replica.snapshot;
  if (!validViewChange(change) || change.epoch !== current.epoch) return 'resync';
  if (change.to <= current.revision) return 'duplicate';
  if (change.from !== current.revision) return 'resync';
  const view = applyViewPatch(current.view, change.buckets, change.status);
  replica.snapshot = { ...current, revision: change.to, view };
  return 'applied';
}

export function replaceViewSnapshot(replica: HostReplica, snapshot: ViewSnapshot) {
  const previous = replica.snapshot.view.buckets;
  const buckets = Object.fromEntries(bucketNames.map((name) => {
    const entries = Object.entries(snapshot.view.buckets[name]).map(([id, value]) => [
      id, viewEqual(previous[name][id], value) ? previous[name][id] : value,
    ]);
    const next = Object.fromEntries(entries);
    const unchanged = Object.keys(previous[name]).length === entries.length
      && entries.every(([id, value]) => previous[name][id as string] === value);
    return [name, unchanged ? previous[name] : next];
  })) as ViewBuckets;
  replica.snapshot = { ...snapshot, view: { ...snapshot.view, buckets } };
}

export function composeState(replica: HostReplica | undefined, windowState: State): State {
  if (!replica) return windowState;
  const { buckets, status } = replica.snapshot.view;
  const activity = { ...pickFields(buckets, activityBuckets), ...pickFields(status, activityStatus) };
  return {
    ...windowState,
    activity,
    ...pickFields(buckets, recordBuckets),
    ...pickFields(status, stateStatus),
    signin: status.signin ?? undefined,
    model: preferredModel(windowState.prefs, status.models, status.sessionDefaultModel),
    ops: buckets.ops as unknown as State['ops'],
    threads: buckets.threads,
    suggested: buckets.suggested,
    ui: { ...windowState.ui, ...activity },
  };
}
