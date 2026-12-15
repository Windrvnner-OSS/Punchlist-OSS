import { chained } from '../domain/errors';
import { failureParts, resultError } from '../domain/result';
import { sha256 } from '../domain/sha256';
import { noted } from '../ports/errorNotes';
import { ingestMeaningFrame, windowsFromUnits } from './meaningIngest';
import { orderMeaning } from './meaningRanking';
import { nextMeaningPass, serialQueue, type MeaningSearch } from './meaningSearch';

const RECORD_KINDS = ['qa', 'findings', 'asked'] as const;
const RECORD_SCOPE_MARKER = '-records-';
export type RecordKind = typeof RECORD_KINDS[number];

export function isRecordScope(dealId: string): boolean {
  return RECORD_KINDS.some((kind) => dealId.endsWith(`${RECORD_SCOPE_MARKER}${kind}`));
}
type MeaningRecord = { id: string; text: string };
export type RecordScores = ReadonlyMap<string, number>;
type Scope = { queue: ReturnType<typeof serialQueue>; indexed?: ReadonlySet<string> };

/** Keep record inventories separate from documents and from the filtered gap-search pool (#1961). */
export function meaningRecords(search: MeaningSearch) {
  const scopes = new Map<string, Scope>();
  return (dealId: string, kind: RecordKind, query: string, records: readonly MeaningRecord[]) => {
    const name = `${dealId}${RECORD_SCOPE_MARKER}${kind}`;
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
    id, text, frame: sha256(JSON.stringify([id, text])),
  }));
  const ids = frames.map(({ frame }) => frame);
  const unchanged = scope.indexed?.size === ids.length && ids.every((id) => scope.indexed?.has(id));
  if (!unchanged) {
    delete scope.indexed;
    await coverRecords(search, scope, name, frames, ids);
  }
  const { result, status, missingModel, missingReplacement } = await search.rank(name, query, ids);
  if (!result.ok) {
    if (!missingModel) throw chained(failureParts(result.error).message, result.error);
    noted(resultError(result.error), 'Record search used keyword ranking');
    return null;
  }
  if (status?.unembedded) {
    delete scope.indexed;
    if (mustBeComplete) return incompleteGapRanking(missingReplacement);
  }
  return new Map(frames.flatMap(({ id, frame }) => {
    const score = result.value.get(frame);
    return score === undefined ? [] : [[id, score]];
  }));
}

async function coverRecords(
  search: MeaningSearch, scope: Scope, name: string,
  frames: readonly { frame: string; text: string }[], ids: readonly string[],
): Promise<void> {
  const pass = nextMeaningPass();
  try {
    const unreadableIds = await ingestRecords(search, name, frames, pass);
    if (unreadableIds === undefined) return;
    await search.cover(name, { docIds: ids, completeListing: true, unreadableIds }, pass);
    if (!unreadableIds.length) scope.indexed = new Set(ids);
  } finally {
    await search.endPass(pass);
  }
}

async function ingestRecords(
  search: MeaningSearch, name: string, frames: readonly { frame: string; text: string }[], pass: number,
): Promise<string[] | undefined> {
  const unreadableIds: string[] = [];
  for (const { frame, text } of frames) {
    const outcome = await ingestMeaningFrame(search, name, frame, windowsFromUnits([text]), pass);
    // A missing optional model says nothing about record readability (#2163).
    if (outcome === 'missingModel') return;
    if (outcome === 'failed') unreadableIds.push(frame);
  }
  return unreadableIds;
}

/** A missing optional replacement must not block keyword search of the complete question pool (#2163). */
function incompleteGapRanking(missingReplacement?: string): null {
  if (missingReplacement === undefined) {
    throw new Error('Some eligible questions could not be indexed for meaning search');
  }
  noted(new Error(missingReplacement), 'Gap search used keyword ranking');
  return null;
}

export function orderRecordMeaning<T extends { id: string }>(records: T[], scores: RecordScores) {
  return orderMeaning(records, scores, ({ id }) => id, () => 0);
}
