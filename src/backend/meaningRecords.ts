import { chained } from '../domain/errors';
import { createHash } from 'node:crypto';
import { ingestMeaning, windowsFromUnits } from './meaningIngest';
import { orderMeaning } from './meaningRanking';
import { serialQueue, type MeaningSearch } from './meaningSearch';

export type RecordKind = 'qa' | 'findings' | 'asked';
export type MeaningRecord = { id: string; text: string };
export type RecordScores = ReadonlyMap<string, number>;
type Scope = { queue: ReturnType<typeof serialQueue>; indexed?: ReadonlySet<string> };

/** Keep record inventories separate from documents and from the filtered gap-search pool (#1961). */
export function meaningRecords(search: MeaningSearch) {
  const scopes = new Map<string, Scope>();
  return (dealId: string, kind: RecordKind, query: string, records: readonly MeaningRecord[]) => {
    const name = `${dealId}-records-${kind}`;
    const scope = scopes.get(name) ?? { queue: serialQueue() };
    scopes.set(name, scope);
    return scope.queue(() => rankRecordsInScope(search, scope, name, query, records, kind === 'asked'));
  };
}

async function rankRecordsInScope(
  search: MeaningSearch, scope: Scope, name: string, query: string, records: readonly MeaningRecord[],
  mustBeComplete: boolean,
): Promise<RecordScores | null> {
  if (!records.length) return new Map();
  // Edited text gets a new frame. Coverage can retire old frames without touching the document inventory.
  const frames = records.map(({ id, text }) => ({
    id, text, frame: createHash('sha256').update(JSON.stringify([id, text])).digest('hex'),
  }));
  const ids = frames.map(({ frame }) => frame);
  const unchanged = scope.indexed?.size === ids.length && ids.every((id) => scope.indexed?.has(id));
  if (!unchanged) {
    delete scope.indexed;
    const unreadableIds: string[] = [];
    for (const { frame, text } of frames) {
      if (!await ingestMeaning(search, name, frame, windowsFromUnits([text]))) unreadableIds.push(frame);
    }
    await search.cover(name, { docIds: ids, completeListing: true, unreadableIds });
    if (!unreadableIds.length) scope.indexed = new Set(ids);
  }
  const { result, status, missingModel } = await search.rank(name, query, ids);
  if (missingModel) return null;
  // biome-ignore lint/plugin: render-error allowance, area PR 11
  if (!result.ok) throw chained(result.error.message, result.error);
  if (status?.unembedded) {
    delete scope.indexed;
    if (mustBeComplete) throw new Error('Some eligible questions could not be indexed for meaning search');
  }
  return new Map(frames.flatMap(({ id, frame }) => {
    const score = result.value.get(frame);
    return score === undefined ? [] : [[id, score]];
  }));
}

export function orderRecordMeaning<T extends { id: string }>(records: T[], scores: RecordScores) {
  return orderMeaning(records, scores, ({ id }) => id, () => 0);
}
