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

export interface MeaningSearch {
  needs(dealId: string, docId: string, pass: number): Promise<boolean>;
  /** the documents among `docIds` that need indexing: `needs` for each, with the manifest and file read once (#2275) */
  missing(dealId: string, docIds: readonly string[], pass: number): Promise<string[]>;
  adopt(dealId: string, docIds: readonly string[], pass: number): Promise<string[]>;
  put(dealId: string, docId: string, batches: AsyncIterable<readonly string[]>): Promise<void>;
  cover(dealId: string, coverage: MeaningCoverage, pass: number): Promise<void>;
  rank(dealId: string, query: string, docIds: readonly string[]): Promise<MeaningRanking>;
  scoreCandidatePairs(
    dealId: string, pairs: readonly MeaningCandidatePair[], known?: KnownMeaningScores,
  ): Promise<MeaningPairScores>;
  endPass(pass: number): Promise<void>;
  endIngestion(): Promise<void>;
  close(): Promise<void>;
}

let passCounter = 0;

export function nextMeaningPass(): number {
  return ++passCounter;
}

/** Allow for Float32 rounding when checking that incoming rows have unit norm. */
const UNIT_NORM_TOLERANCE = 0.00001;

export function validVectors(vectors: Float32Array, dimensions: number): boolean {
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
