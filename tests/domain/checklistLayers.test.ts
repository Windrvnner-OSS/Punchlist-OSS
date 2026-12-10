import { expect, it } from 'vitest';
import { dealLayers } from '../../src/domain/checklist';

it('always includes the general layer and includes only named deal layers in order', () => {
  expect(dealLayers({})).toEqual([{ layer: 'broad', value: '' }]);
  expect(dealLayers({ product: 'Loan', sector: 'Energy', technology: 'Wind' })).toEqual([
    { layer: 'broad', value: '' },
    { layer: 'product', value: 'Loan' },
    { layer: 'sector', value: 'Energy' },
    { layer: 'technology', value: 'Wind' },
  ]);
});
