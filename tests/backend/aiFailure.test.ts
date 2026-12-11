import { describe, expect, it, vi } from 'vitest';
import {
  causeOf, failure, keepFailure, namedFailure, notRead, rejectedReply, unreadBecause,
} from '../../src/backend/aiFailure';
import { UNREAD_REPLY } from '../../src/backend/limits';
import { MemoryFailures } from '../adapters/failures';
import { errorText, fail, resultValue } from '../../src/domain/result';

it('keeps what the service said beside an unreachable failure and a failed one', () => {
  const unreachable = Object.assign(new Error('HTTP 529: overloaded'), { code: 'unreachable' });
  expect(failure(unreachable, 'The draft failed')).toMatchObject({
    ok: false, error: { kind: 'unreachable', cause: expect.stringContaining('HTTP 529') },
  });
  expect(failure(new Error('HTTP 500: boom'), 'The draft failed')).toMatchObject({
    ok: false, error: { kind: 'failed', message: 'The draft failed', cause: expect.stringContaining('HTTP 500') },
  });
});

it.each([
  { fields: { code: 'unreachable', reason: 'quota' }, structured: true },
  { fields: { code: 'unreachable', signedOut: true }, structured: false },
  { fields: { code: 'spent' }, structured: false },
])('preserves nested provider text in the display message for $fields', ({ fields, structured }) => {
  const diagnostic = new Error('HTTP 429: provider diagnostic.');
  const error = namedFailure(Object.assign(new Error('Request failed', { cause: diagnostic }), fields), 'm-1');
  const result = failure(error, 'Failed');
  const message = 'claude (m-1): Request failed: HTTP 429: provider diagnostic.';
  expect(result).toMatchObject({ error: { message } });
  if (structured) {
    expect(result).toMatchObject({ error: { cause: message } });
  }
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
  const cause = expect.stringMatching(/\(a-model\): The model call failed: plain text$/);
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

it('names a frozen error that carries only a model, and follows a cause through each link', () => {
  const nested = new Error('outer', { cause: new Error('inner', { cause: 'root' }) });
  const frozen = Object.freeze(Object.assign(nested, { model: 'its-own' }));
  const named = namedFailure(frozen, 'a-model');
  expect(named).toMatchObject({ model: 'its-own', provider: expect.any(String) });
  const cause = expect.stringMatching(/\(its-own\): The model call failed: outer: inner: root$/);
  expect(failure(named, 'Failed')).toMatchObject({ error: { cause } });
});

it('says on stderr why the failure log could not be written, beside what failed', () => {
  const written: string[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...parts) => { written.push(parts.join(' ')); });
  const refused = fail({ kind: 'failed', message: 'Log write failed', cause: 'EIO: log diagnostic' });
  const refusing = { record: () => refused, read: () => [] };
  keepFailure(refusing as never, 'draft', 'q_1', new Error('HTTP 500'), '2026-12-07T10:00:00Z');
  spy.mockRestore();
  expect(written.join('\n')).toContain('Log write failed (EIO: log diagnostic)');
  expect(written.join('\n')).toContain('HTTP 500');
});

it('carries the cause a result holds through the exception a workflow reads it as', () => {
  expect(() => resultValue(fail({ kind: 'failed', message: 'Read failed', cause: 'claude (fast): disk diagnostic' })))
    .toThrow(expect.objectContaining({ cause: 'claude (fast): disk diagnostic' }));
});

it('names an error whose model field cannot be written, and keeps a cause chain of any length', () => {
  const fixed = new Error('wire error');
  Object.defineProperty(fixed, 'model', { value: 'provider-model' });
  expect(namedFailure(fixed, 'a-model')).toMatchObject({ model: 'provider-model', provider: expect.any(String) });
  let chain: Error = new Error('provider root');
  for (let link = 0; link < 10; link++) chain = new Error(`wrapper ${link}`, { cause: chain });
  expect(causeOf(namedFailure(chain, 'fast-model'))).toMatch(/wrapper 0: provider root$/);
});

it('never half tags an error whose model field cannot be written, however often it is named', () => {
  const fixed = new Error('wire error');
  Object.defineProperty(fixed, 'model', { value: undefined });
  const first = namedFailure(fixed, 'a-model');
  const second = namedFailure(first, 'b-model');
  expect(fixed).not.toHaveProperty('provider');
  expect(second).toBe(first);
  expect(causeOf(second)).toMatch(/\(a-model\): The model call failed: wire error$/);
});

it('names an error whose inherited model field is read-only, keeping that model', () => {
  const inherited = Object.create(Error.prototype, { model: { value: 'real-model' } });
  const wire = Object.setPrototypeOf(new Error('wire error'), inherited);
  expect(causeOf(namedFailure(wire, 'fallback-model'))).toMatch(/\(real-model\): wire error$/);
});

it('names an error whose inherited model setter refuses, without running the setter', () => {
  const refusing = Object.create(Error.prototype, {
    model: { get: () => 'real-model', set: () => { throw new Error('model setter refused'); } },
  });
  const wire = Object.setPrototypeOf(new Error('HTTP 400: too long'), refusing);
  expect(causeOf(namedFailure(wire, 'fallback-model'))).toMatch(/\(real-model\): HTTP 400: too long$/);
});

it('names a thrown value that cannot be turned into text, and why', () => {
  const stubborn = { toString() { throw new Error('formatting failed'); } };
  expect(errorText(stubborn)).toMatch(/\[object Object\] \(it could not be turned into text: formatting failed\)$/);
});

it('names a value whose formatting keeps throwing itself, without overflowing the stack', () => {
  const loop: { toString(): never } = { toString() { throw loop; } };
  expect(errorText(loop)).toMatch(/\[object Object\] \(it could not be turned into text: \[object Object\]\)$/);
});

it('keeps the reason a reply was refused, its text and the model, and puts neither in the cause', () => {
  const reason = ' It named ids it was not given: q_X.';
  const error = rejectedReply('m-1', '{"text":"See q_X"}', reason);
  expect(error).toMatchObject({ reason, reply: '{"text":"See q_X"}', model: 'm-1' });
  expect(causeOf(error)).toMatch(/\(m-1\): The reply could not be used\.$/);
  expect(causeOf(error)).not.toContain('q_X');
  expect(rejectedReply('m-1', 'x', true)).not.toHaveProperty('reason');
  expect(causeOf(rejectedReply('m-1', 'x', true))).toMatch(/\(m-1\): The reply could not be used\.$/);
});

it('keeps the rejected reply beside the cause in the failure log', () => {
  const log = new MemoryFailures();
  const error = rejectedReply('m-1', 'the whole reply', ' Names q_X.');
  keepFailure(log, 'rejected reply', 'answer', error, '2026-12-07T10:00:00Z');
  expect(log.lines).toEqual([{
    at: '2026-12-07T10:00:00Z', what: 'rejected reply', id: 'answer', reply: 'the whole reply',
    cause: expect.stringContaining('Names q_X.'),
  }]);
  keepFailure(log, 'draft', 'q_1', new Error('plain'), '2026-12-07T10:00:00Z');
  expect(log.lines[1]).not.toHaveProperty('reply');
});

describe('notRead and unreadBecause', () => {
  it('keeps the reason as the cause of the failure', () => {
    const failed = notRead('The reply had no paragraphs.');
    expect(failed).toEqual({
      ok: false, error: { kind: 'failed', message: UNREAD_REPLY, cause: 'The reply had no paragraphs.' },
    });
  });

  it('keeps the reason in the chain of an unread error', () => {
    const error = unreadBecause('The reply had no "items" list.');
    expect((error as { code?: string }).code).toBe('unread');
    expect(causeOf(error)).toContain('The reply had no "items" list.');
  });
});

it('retains the exact spend-cap message and model through a failed read rebuilt as an exception', () => {
  const message = 'Budget reached. Resets at 00:00 UTC.';
  const original = Object.freeze(Object.assign(new Error(message), { code: 'unreachable', reason: 'quota' }));
  const result = failure(namedFailure(original, 'fast-model'), 'No reply');
  const diagnostic = `claude (fast-model): The model call failed: ${message}`;
  expect(result).toEqual({
    ok: false,
    error: { kind: 'unreachable', reason: 'quota', message: diagnostic, cause: diagnostic },
  });
  expect(() => resultValue(result)).toThrow(expect.objectContaining({
    message: diagnostic, cause: diagnostic, reason: 'quota',
  }));
});
