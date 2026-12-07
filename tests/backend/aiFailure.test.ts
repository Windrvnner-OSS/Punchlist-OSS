import { expect, it } from 'vitest';
import { failure, namedFailure } from '../../src/backend/aiFailure';

it('keeps what the service said beside an unreachable failure and a failed one', () => {
  const unreachable = Object.assign(new Error('HTTP 529: overloaded'), { code: 'unreachable' });
  expect(failure(unreachable, 'The draft failed')).toMatchObject({
    ok: false, error: { kind: 'unreachable', cause: expect.stringContaining('HTTP 529') },
  });
  expect(failure(new Error('HTTP 500: boom'), 'The draft failed')).toMatchObject({
    ok: false, error: { kind: 'failed', message: 'The draft failed', cause: expect.stringContaining('HTTP 500') },
  });
});

it('names the provider and model id beside what the service said', () => {
  const error = namedFailure(new Error('HTTP 400: bad request'), 'claude-haiku-5-5');
  expect(failure(error, 'The draft failed')).toMatchObject({
    ok: false,
    error: { message: 'The draft failed', cause: 'claude (claude-haiku-5-5): HTTP 400: bad request' },
  });
});

it('keeps the first provider and model that named an error, and leaves a thrown string as text', () => {
  const once = namedFailure(new Error('x'), 'first-model');
  expect(namedFailure(once, 'second-model')).toBe(once);
  expect(namedFailure('plain text', 'a-model')).toBe('plain text');
});
