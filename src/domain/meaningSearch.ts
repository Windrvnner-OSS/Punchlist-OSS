export type MeaningModel = 'small' | 'medium';

export type MeaningIndexStatus = {
  serving: MeaningModel | null;
  indexed: number;
  total: number;
  unembedded: number;
} | null;
