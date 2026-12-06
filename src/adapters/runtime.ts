import { ulid } from 'ulid';
import type { Clock, Ids } from '../ports';

export const systemClock: Clock = { now: () => new Date().toISOString() };
export const ulidIds: Ids = { next: (prefix) => `${prefix}_${ulid()}` };
