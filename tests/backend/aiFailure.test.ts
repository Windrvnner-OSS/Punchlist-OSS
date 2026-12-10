import { describe, expect, it, vi } from 'vitest';
import {
  causeOf, failure, keepFailure, namedFailure, notRead, quotaFailure, rejectedReply, unreadBecause, unreadReply,
} from '../../src/backend/aiFailure';
import { UNREAD_REPLY } from '../../src/backend/limits';
import { MemoryFailures } from '../adapters/failures';
import { errorChainText, errorText, fail, resultError, resultValue } from '../../src/domain/result';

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

it('names a frozen error that carries only a model, and follows a cause through each link', () => {
  const nested = new Error('outer', { cause: new Error('inner', { cause: 'root' }) });
  const frozen = Object.freeze(Object.assign(nested, { model: 'its-own' }));
  const named = namedFailure(frozen, 'a-model');
  expect(named).toMatchObject({ model: 'its-own', provider: expect.any(String) });
  const cause = expect.stringMatching(/\(its-own\): outer: inner: root$/);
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
  expect(causeOf(second)).toMatch(/\(a-model\): wire error$/);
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

it('D4 keeps the refused reply off the original exception, including when it is a cause', () => {
  const reason = ' It named ids it was not given: q_X.';
  const error = rejectedReply('m-1', '{"text":"See q_X"}', reason);
  expect(error).toMatchObject({ reason, model: 'm-1' });
  expect(error).not.toHaveProperty('reply');
  expect(unreadReply('m-1', 'unread reply text')).not.toHaveProperty('reply');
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

it('keeps request identity when converting a quota exception directly', () => {
  const error = Object.assign(new Error('Budget reached'), {
    code: 'unreachable', reason: 'quota', requestId: 'quota-request',
  });
  expect(quotaFailure(error)).toEqual({
    kind: 'unreachable', reason: 'quota', message: 'Budget reached', requestId: 'quota-request',
  });
});

it('retains the exact spend-cap message and model through a failed read rebuilt as an exception', () => {
  const message = 'Budget reached. Resets at 00:00 UTC.';
  const original = Object.freeze(Object.assign(new Error(message), { code: 'unreachable', reason: 'quota' }));
  const result = failure(namedFailure(original, 'fast-model'), 'No reply');
  expect(result).toMatchObject({ error: { kind: 'unreachable', reason: 'quota', message,
    cause: expect.stringContaining(`(fast-model): ${message}`),
  } });
  expect(() => resultValue(result)).toThrow(expect.objectContaining({ message, reason: 'quota' }));
});

it('D4 keeps refused reply text only in the log and exposes its reason in diagnostic text', () => {
  const reply = 'Raw refused reply sentinel';
  const reason = 'The reply named question-id-sentinel.';
  const original = rejectedReply('m-1', reply, reason);
  const result = failure(original, 'Draft failed');
  if (result.ok) throw new Error('A refused reply unexpectedly succeeded');
  const thrown = resultError(result.error);
  const log = new MemoryFailures();
  keepFailure(log, 'draft', 'question-id', original, '2026-12-10T00:00:00Z');
  expect(log.read()[0]).toMatchObject({ reply, cause: expect.stringContaining(reason) });
  expect(thrown).toMatchObject({ refusalReason: reason });
  expect(thrown).not.toHaveProperty('reply');
  expect(errorChainText(thrown)).toContain(reason);
  expect(errorChainText(thrown)).not.toContain(reply);
});

it('D2 failure text carries cause and identity (stderr fallback)', () => {
  const reply = 'Raw refused reply sentinel';
  const reason = 'The reply named question-id-sentinel.';
  const record = () => fail({
    kind: 'conflict', message: 'Write refused', recordId: 'failure-log-record',
    expected: 4, actual: 7, cause: 'Filesystem refused write',
  });
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    keepFailure({ record, read: () => [] }, 'draft', 'question-id', rejectedReply('m-1', reply, reason), 'now');
    expect(stderr.mock.calls.flat().join(' ')).toContain('failure-log-record');
    expect(stderr.mock.calls.flat().join(' ')).toContain('actual: 7');
    expect(stderr.mock.calls.flat().join(' ')).toContain('Filesystem refused write');
    expect(stderr.mock.calls.flat().join(' ')).toContain(reason);
    expect(stderr.mock.calls.flat().join(' ')).not.toContain(reply);
  } finally {
    stderr.mockRestore();
  }
});
