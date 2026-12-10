import { chained } from '../../src/domain/errors';
import { errorText } from '../../src/domain/result';

export function nestedFailure() {
  const driver = Object.assign(new Error('Disk unavailable'), { provider: 'Stand-in', model: 'test-model' });
  return chained('Reading the shared file', driver);
}

export const nestedCause = errorText(nestedFailure());
