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

it('keeps the first provider and model that named an error, and wraps a thrown string so it can be named', () => {
  const once = namedFailure(new Error('x'), 'first-model');
  expect(namedFailure(once, 'second-model')).toBe(once);
  const wrapped = namedFailure('plain text', 'a-model');
  const cause = expect.stringMatching(/\(a-model\): plain text$/);
  expect(failure(wrapped, 'Failed')).toMatchObject({ error: { cause } });
});

it('names a frozen error, and a call that already names its model keeps it', () => {
  const frozen = Object.freeze(Object.assign(new Error('HTTP 500'), { code: 'unreachable' }));
  const named = namedFailure(frozen, 'a-model');
  expect(named).not.toBe(frozen);
  expect(named).toMatchObject({ code: 'unreachable', provider: expect.any(String), model: 'a-model' });
  expect(failure(named, 'Failed')).toMatchObject({
    error: { kind: 'unreachable', cause: expect.stringContaining('HTTP 500') },
  });
  const own = Object.assign(new Error('x'), { model: 'its-own' });
  expect(namedFailure(own, 'a-model')).toBe(own);
});

it('keeps the cause an error carries beside its own words', () => {
  const error = new Error('could not be reached', { cause: new Error('ECONNRESET at 10.0.0.1') });
  expect(failure(error, 'Failed')).toMatchObject({ error: { cause: 'could not be reached: ECONNRESET at 10.0.0.1' } });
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
