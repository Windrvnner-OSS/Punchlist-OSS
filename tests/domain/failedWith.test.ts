// A thrown error becomes a failed result that says what was being done, then the error's own text (#1646).
import { describe, expect, it } from 'vitest';
import { errorText, failedAs, failedWith, rejected } from '../../src/domain/result';

describe('a thrown error as a failed result', () => {
  it('has the text of an error, and of anything else thrown', () => {
    expect(errorText(new Error('boom'))).toBe('boom');
    expect(errorText('plain')).toBe('plain');
  });

  it('has the fields of a thrown object that has no message', () => {
    expect(errorText({ code: 'UND_ERR_SOCKET', detail: 1 })).toBe('{"code":"UND_ERR_SOCKET","detail":1}');
  });

  it('says what was being done, then the error’s text', () => {
    expect(failedWith('The file could not be read', new Error('boom')))
      .toEqual({ ok: false, error: { kind: 'failed', message: 'The file could not be read: boom' } });
  });

  it('keeps the kind of failure the caller reports', () => {
    expect(failedAs('notFound', 'It is gone', new Error('boom')))
      .toEqual({ ok: false, error: { kind: 'notFound', message: 'It is gone: boom' } });
    expect(failedAs('unreachable', 'The folder could not be reached', new Error('boom')))
      .toEqual({ ok: false, error: { kind: 'unreachable', message: 'The folder could not be reached: boom' } });
  });
});

it('includes the affected record in a rejection when given', () => {
  expect(rejected('No draft', 'question')).toEqual({ kind: 'rejected', message: 'No draft', recordId: 'question' });
  expect(rejected('No draft')).toStrictEqual({ kind: 'rejected', message: 'No draft' });
});
