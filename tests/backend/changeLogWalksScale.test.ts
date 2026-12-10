import { expect, test, vi } from 'vitest';
import type { Ver } from '../../src/backend/changeLines';
import { DraftFold } from '../../src/backend/changeLogDrafts';
import { oneImport, restoredTwiceGivesWay } from '../../src/backend/changeLogHeads';

const count = 1_100_000;
const version = (ver: string, base: string[], data: unknown = { text: 'Confirm the agreement' }): Ver => ({
  kind: 'question', id: 'agreement', ver, base, data, schema: 1,
  at: '2026-12-01T00:00:00.000Z', by: 'Reviewer', from: 'Office', pc: 'office', stamp: ver,
});
const graph = (...versions: Ver[]) => {
  const records = new Map(versions.map((entry) => [entry.ver, entry]));
  return { version: (ver: string) => records.get(ver), withdrawn: () => false };
};

test('finds the original import below a version with 1.1 million bases', () => {
  const imported = version('imported', []);
  const bridge = version('bridge', Array<string>(count).fill(imported.ver));
  const edit = version('edit', [bridge.ver], { text: 'Confirm the signed agreement' });
  const twin = version('twin', []);
  expect(oneImport([edit, twin], 'question', graph(imported, bridge, edit, twin))).toEqual([edit]);
}, 30_000);

test('finds the twin restore among 1.1 million ancestors', () => {
  const deleted: Ver = { ...version('deleted', []), del: true };
  const restore = version('restore', [deleted.ver]);
  const twin = version('twin', [deleted.ver]);
  const other = version('other', []);
  const parents = Array<string>(count).fill(other.ver);
  parents[0] = twin.ver;
  const edit = version('edit', parents, { text: 'Confirm the signed agreement' });
  const heads = restoredTwiceGivesWay([restore, edit], graph(deleted, restore, twin, other, edit));
  expect(heads.map(({ ver }) => ver)).toEqual([edit.ver]);
}, 30_000);

test('folds a draft across 1.1 million bases without losing the current version', () => {
  const original = version('original', []);
  const draft = { ...version('draft', Array<string>(count).fill(original.ver)), schema: 2 };
  const folded = new DraftFold(graph(original, draft)).fold([draft]);
  expect(folded?.heads.map(({ ver, schema }) => ({ ver, schema }))).toEqual([{ ver: draft.ver, schema: 2 }]);
}, 30_000);

test('carries the highest schema among 1.1 million draft winners', () => {
  const first = version('first', []);
  const last = { ...version('last', []), schema: 3 };
  const heads = Array<Ver>(count).fill(first);
  heads[count - 1] = last;
  const fold = new DraftFold(graph(first, last));
  // Isolate the schema scan from the pairwise conflict checks. The two distinct versions have equal content.
  const phases = fold as unknown as {
    anyCallSinceParting: () => boolean;
    groupCarrying: (heads: Ver[], draft: unknown, schema: number) => { rep: Ver; members: Ver[] }[];
  };
  vi.spyOn(phases, 'anyCallSinceParting').mockReturnValue(false);
  const groupCarrying = phases.groupCarrying.bind(fold);
  vi.spyOn(phases, 'groupCarrying').mockImplementation((_heads, draft, schema) => [{
    ...groupCarrying([first], draft, schema)[0], members: [],
  }]);
  expect(fold.fold(heads)?.heads[0].schema).toBe(3);
}, 30_000);
