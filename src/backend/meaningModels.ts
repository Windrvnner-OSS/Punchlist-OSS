import type { MeaningModel } from '../domain/meaningSearch';

export const MEANING_PRECISION = 'q8';
export const MEANING_TOKEN_LIMIT = 512;
/** Most padded tokens (rows times the longest row) in one model call. Measured fastest on 4 CPU cores. */
export const MEANING_BATCH_TOKENS = 1024;

interface MeaningModelSpec {
  dimensions: 384 | 768;
  pooling: 'cls' | 'mean';
  queryPrefix: string;
  passagePrefix: string;
}

const specs: Record<MeaningModel, MeaningModelSpec> = {
  small: {
    dimensions: 384,
    pooling: 'cls',
    queryPrefix: 'Represent this sentence for searching relevant passages: ',
    passagePrefix: '',
  },
  medium: {
    dimensions: 768,
    pooling: 'mean',
    queryPrefix: 'query: ',
    passagePrefix: 'passage: ',
  },
};

export function meaningModelSpec(model: MeaningModel): MeaningModelSpec {
  return specs[model];
}
