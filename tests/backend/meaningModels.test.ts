import { expect, it } from 'vitest';
import { MEANING_PRECISION, MEANING_TOKEN_LIMIT, meaningModelSpec } from '../../src/backend/meaningModels';

it('describes both local meaning models', () => {
  expect(meaningModelSpec('small')).toEqual({
    dimensions: 384,
    pooling: 'cls',
    queryPrefix: 'Represent this sentence for searching relevant passages: ',
    passagePrefix: '',
  });
  expect(meaningModelSpec('medium')).toEqual({
    dimensions: 768,
    pooling: 'mean',
    queryPrefix: 'query: ',
    passagePrefix: 'passage: ',
  });
  expect(MEANING_PRECISION).toBe('q8');
  expect(MEANING_TOKEN_LIMIT).toBe(512);
});
