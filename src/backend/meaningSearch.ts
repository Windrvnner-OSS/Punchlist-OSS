import type { MeaningIndexStatus, MeaningModel } from '../domain/meaningSearch';
import type { Result } from '../domain/result';
import { meaningModelSpec } from './meaningModels';
import { retrier, type RetryOptions } from './retry';
import { isKind, whenSettled } from '../domain/errors';
import { noted } from '../ports/errorNotes';

export interface MeaningCoverage {
  docIds: readonly string[];
  completeListing: boolean;
  unreadableIds?: readonly string[];
}

export interface MeaningRanking {
  result: Result<Map<string, number>>;
  /** Absent when the failure measured nothing. */
  status?: MeaningIndexStatus;
  missingModel?: boolean;
  /** The requested replacement is missing, but the previous model can still rank its indexed records. */
  missingReplacement?: string;
}

export interface MeaningEncoder {
  check?(model: MeaningModel): Promise<void>;
  encode(model: MeaningModel, kind: 'query' | 'passage', texts: readonly string[]): Promise<Float32Array>;
  dispose(): Promise<void>;
}

export type MeaningCandidatePair = readonly [string, string];

export type KnownMeaningScores = ReadonlyMap<string, ReadonlyMap<string, number>>;

export interface MeaningPairScores {
  model: MeaningModel;
  scores: Map<string, number>;
}

export function candidatePairKey([left, right]: MeaningCandidatePair): string {
  return JSON.stringify(left < right ? [left, right] : [right, left]);
}

const PROVISIONAL_MEANING_NEIGHBOURS = 10;

export function mutualMeaningNeighbours(
  pairs: readonly MeaningCandidatePair[], sharedScores: ReadonlyMap<string, number>,
): Set<string> {
  const adjacency = new Map<string, { docId: string; key: string; score: number }[]>();
  for (const pair of pairs) {
    const key = candidatePairKey(pair);
    const score = sharedScores.get(key);
    // An absent score leaves the edge to words-only evidence.
    if (score === undefined) continue;
    const [left, right] = pair;
    for (const [from, docId] of [[left, right], [right, left]]) {
      const neighbours = adjacency.get(from) ?? [];
      neighbours.push({ docId, key, score });
      adjacency.set(from, neighbours);
    }
  }
  const selected = new Set<string>();
  const mutual = new Set<string>();
  for (const neighbours of adjacency.values()) {
    neighbours.sort((left, right) => right.score - left.score || (left.docId < right.docId ? -1 : 1));
    for (const { key } of neighbours.slice(0, PROVISIONAL_MEANING_NEIGHBOURS)) {
      if (selected.has(key)) mutual.add(key);
      selected.add(key);
    }
  }
  return mutual;
}

export interface MeaningSearch {
  needs(dealId: string, docId: string): Promise<boolean>;
  put(dealId: string, docId: string, batches: AsyncIterable<readonly string[]>): Promise<void>;
  cover(dealId: string, coverage: MeaningCoverage): Promise<void>;
  rank(dealId: string, query: string, docIds: readonly string[]): Promise<MeaningRanking>;
  scoreCandidatePairs(
    dealId: string, pairs: readonly MeaningCandidatePair[], known?: KnownMeaningScores,
  ): Promise<MeaningPairScores>;
  endIngestion(): Promise<void>;
  close(): Promise<void>;
}

/** Allow for Float32 rounding when checking that incoming rows have unit norm. */
const UNIT_NORM_TOLERANCE = 0.00001;

function validVectors(vectors: Float32Array, dimensions: number): boolean {
  if (vectors.length === 0 || vectors.length % dimensions) return false;
  for (let offset = 0; offset < vectors.length; offset += dimensions) {
    let squaredNorm = 0;
    for (let column = 0; column < dimensions; column++) {
      const value = vectors[offset + column];
      squaredNorm += value * value;
    }
    if (!Number.isFinite(squaredNorm) || Math.abs(squaredNorm - 1) > UNIT_NORM_TOLERANCE) return false;
  }
  return true;
}

export function meaningSession(encoder: MeaningEncoder, retry?: RetryOptions) {
  const retried = retrier(retry);
  const missing = new Map<MeaningModel, unknown>();
  let loaded: MeaningModel | undefined;

  async function dispose(): Promise<void> {
    if (loaded === undefined) return;
    await encoder.dispose();
    loaded = undefined;
  }

  function rememberMissing(model: MeaningModel, error: unknown): void {
    if (isKind(error, 'missingModel')) missing.set(model, error);
  }

  return {
    dispose,
    async available(model: MeaningModel): Promise<boolean> {
      if (missing.has(model)) return false;
      try {
        await encoder.check?.(model);
        return true;
      } catch (error) {
        rememberMissing(model, error);
        if (!missing.has(model)) throw error;
        noted(error, 'checking the meaning model before publishing the index');
        return false;
      }
    },
    missing: (model: MeaningModel) => missing.has(model),
    missingError: (model: MeaningModel) => missing.get(model),
    async encode(
      model: MeaningModel,
      kind: 'query' | 'passage',
      texts: readonly string[],
      checkActive: () => void = () => {},
    ): Promise<Float32Array> {
      if (missing.has(model)) throw missing.get(model);
      if (loaded !== model) await dispose();
      const { dimensions } = meaningModelSpec(model);
      return retried(async () => {
        checkActive();
        loaded = model;
        const vectors = await encoder.encode(model, kind, texts).catch((error: unknown) => {
          rememberMissing(model, error);
          throw error;
        });
        if (!validVectors(vectors, dimensions)) {
          throw new Error('Meaning search returned invalid vectors.');
        }
        return vectors;
      });
    },
  };
}

export function serialQueue() {
  let pending: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const next = pending.then(run);
    pending = whenSettled(next);
    return next;
  };
}
