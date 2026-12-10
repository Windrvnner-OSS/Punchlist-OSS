import type { JournalMutation } from '../../src/backend/journalFrames';

export const clock = () => '2026-01-01T00:00:00Z';

export function put(id: string, rev = 1, data: unknown = id) {
  return { put: { id, env: { kind: 'op', schema: 1, rev, updatedAt: clock(), data } } };
}

export const related = (rev: number) => [
  put('original', rev, { state: 'succeeded', undoneBy: 'inverse' }),
  put('inverse', rev, { state: 'succeeded', input: { opId: 'original' } }),
] satisfies JournalMutation[];
