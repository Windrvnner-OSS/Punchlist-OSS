import type { Operation } from '../domain/model';
import type { HostActivity } from './hostActivity';
import type { Message, State } from './state';

export const recordBuckets = [
  'deals', 'dealLoad', 'questions', 'findings', 'tombstones', 'items', 'firmList', 'members',
  'audit', 'gaps', 'checks', 'progress', 'checklists', 'checklistFailures', 'conflicts', 'indexing',
] as const;
export const activityBuckets = ['indexWaiting', 'indexWhy', 'researching'] as const;
export const bucketNames = [...recordBuckets, ...activityBuckets, 'ops', 'threads', 'suggested'] as const;

export type ViewOperation = Pick<Operation,
  'id' | 'command' | 'targets' | 'dealId' | 'state' | 'startedAt' | 'settledAt' | 'error' | 'undoneBy'
> & { hasInverse: boolean };
type ViewMessage = Omit<Message, 'thread'>;

export type ViewBuckets = Pick<State, typeof recordBuckets[number]> &
  Pick<HostActivity, typeof activityBuckets[number]> & {
    ops: Record<string, ViewOperation>;
    threads: Record<string, ViewMessage[]>;
    suggested: State['suggested'];
  };

export const stateStatus = ['can', 'boot', 'net', 'user', 'models', 'sessionDefaultModel', 'sync'] as const;
export const activityStatus = ['indexStalled', 'missingFolders', 'batch', 'reassessing', 'memoBusy'] as const;
export const statusNames = [...stateStatus, ...activityStatus, 'signin'] as const;
export type ViewStatus = Pick<State, typeof stateStatus[number]> &
  Pick<HostActivity, typeof activityStatus[number]> & { signin: NonNullable<State['signin']> | null };

export interface HostView {
  buckets: ViewBuckets;
  status: ViewStatus;
}

export function pickFields<T, K extends keyof T>(source: T, keys: readonly K[]): Pick<T, K> {
  return Object.fromEntries(keys.map((key) => [key, source[key]])) as Pick<T, K>;
}

export function sourceBucket(state: State, name: keyof ViewBuckets): Record<string, unknown> {
  return name in state ? state[name as keyof State] as Record<string, unknown>
    : state.activity[name as typeof activityBuckets[number]];
}

/** #1739: Pick fields before serialization so private metadata never reaches either wire codec. */
export function projectValue(bucket: keyof ViewBuckets, value: unknown): unknown {
  if (bucket === 'ops') {
    const op = value as Operation;
    const fields = [
      'id', 'command', 'targets', 'dealId', 'state', 'startedAt', 'settledAt', 'error', 'undoneBy',
    ] as const;
    return jsonValue({ ...pickFields(op, fields), hasInverse: !!op.inverse });
  }
  if (bucket === 'threads') {
    const fields = ['id', 'role', 'text', 'sources', 'state', 'at', 'attached', 'research', 'offer'] as const;
    return jsonValue((value as Message[]).map((message) => pickFields(message, fields)));
  }
  return jsonValue(value);
}

export function jsonValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

export function sourceStatus(state: State): ViewStatus {
  return {
    ...pickFields(state, stateStatus),
    ...pickFields(state.activity, activityStatus),
    signin: state.signin ? { out: state.signin.out } : null,
  };
}

export function projectHostView(state: State): HostView {
  const buckets = Object.fromEntries(bucketNames.map((name) => [
    name, Object.fromEntries(Object.entries(sourceBucket(state, name)).map(([key, value]) => [
      key, projectValue(name, value),
    ])),
  ])) as ViewBuckets;
  return { buckets, status: jsonValue(sourceStatus(state)) };
}

export function viewEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  const values = right as Record<string, unknown>;
  return Object.entries(left).every(([key, value]) => Object.hasOwn(values, key) && viewEqual(value, values[key]));
}
