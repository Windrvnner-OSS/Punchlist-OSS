import { it } from 'vitest';
import { flushedWritesTimeout } from '../deadlines';
import { measureScaleSaves } from './sharedFolderAdapterScaleKit';

it('measures 2,500 real-disk successive saves', { timeout: flushedWritesTimeout(2_500, 'successive') }, () => {
  measureScaleSaves('successive');
});
