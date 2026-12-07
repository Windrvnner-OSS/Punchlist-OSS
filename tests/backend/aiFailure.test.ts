import { expect, it } from 'vitest';
import { failure, keepFailure, namedFailure } from '../../src/backend/aiFailure';
import { MemoryFailures } from '../adapters/failures';
import { errorText } from '../../src/domain/result';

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

it('leaves a frozen error, or one that already names a model, as it is', () => {
  const frozen = Object.freeze(new Error('HTTP 500'));
  expect(namedFailure(frozen, 'a-model')).toBe(frozen);
  const named = Object.assign(new Error('x'), { model: 'its-own' });
  expect(namedFailure(named, 'a-model')).toMatchObject({ model: 'its-own' });
  expect(named).not.toHaveProperty('provider');
});

it('reads the message of a thrown object that is not an Error', () => {
  expect(errorText({ message: 'HTTP 503: busy' })).toBe('HTTP 503: busy');
  expect(errorText('plain')).toBe('plain');
});

it('keeps a failure the work carried on from, with its provider and model id', () => {
  const log = new MemoryFailures();
  keepFailure(log, 'summary groups', 'd_1', namedFailure(new Error('HTTP 400: bad'), 'm-1'), '2026-12-07T10:00:00Z');
  expect(log.lines).toHaveLength(1);
  expect(log.lines[0]).toMatchObject({
    what: 'summary groups', id: 'd_1', cause: expect.stringMatching(/\(m-1\): HTTP 400: bad$/),
  });
});
