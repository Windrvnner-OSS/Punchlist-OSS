import { expect, it } from 'vitest';
import { failure } from '../../src/backend/aiFailure';

it('keeps what the service said beside an unreachable failure and a failed one', () => {
  const unreachable = Object.assign(new Error('HTTP 529: overloaded'), { code: 'unreachable' });
  expect(failure(unreachable, 'The draft failed')).toMatchObject({
    ok: false, error: { kind: 'unreachable', cause: expect.stringContaining('HTTP 529') },
  });
  expect(failure(new Error('HTTP 500: boom'), 'The draft failed')).toMatchObject({
    ok: false, error: { kind: 'failed', message: 'The draft failed', cause: expect.stringContaining('HTTP 500') },
  });
});
