import { expect } from 'vitest';

export type Answer = { id: string; response: string };
export type Clash = { recordId: string; versions: { id: string; here?: boolean; data: Answer }[] };

export function expectConflictAnswers(rows: Clash[], expected: ReadonlyMap<string, readonly string[]>) {
  expect(rows).toHaveLength(expected.size);
  expect(rows.map(({ recordId }) => recordId).sort()).toEqual([...expected.keys()].sort());
  for (const { recordId, versions } of rows) {
    expect(versions.map(({ data }) => data.id), recordId).toEqual([recordId, recordId]);
    expect(versions.map(({ data }) => data.response).sort(), recordId).toEqual([...expected.get(recordId)!].sort());
  }
}
