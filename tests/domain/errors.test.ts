// The one way to wrap a caught error and the one way to ignore one: both keep what the error said.
import { describe, expect, it } from 'vitest';
import { chained, expected, whenSettled, withoutSecrets } from '../../src/domain/errors';
import { errorChainText, failedWith } from '../../src/domain/result';

const refused = () => Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' });

describe('a failed result built from a thrown error', () => {
  it('keeps the words of every error in the cause chain', () => {
    const thrown = new TypeError('fetch failed', { cause: refused() });
    expect(failedWith('The service could not be reached', thrown)).toEqual({
      ok: false,
      error: {
        kind: 'failed',
        message: 'The service could not be reached: fetch failed: connect ECONNREFUSED 127.0.0.1:9',
      },
    });
  });
});

describe('chained', () => {
  it('keeps the caught error as the cause with its code and status', () => {
    const cause = Object.assign(new Error('refused'), { code: 'invalid_grant', status: 400 });
    const wrapped = chained('Signing in did not work', cause) as Error & { code?: string; status?: number };
    expect(wrapped.message).toBe('Signing in did not work');
    expect(wrapped.cause).toBe(cause);
    expect([wrapped.code, wrapped.status]).toEqual(['invalid_grant', 400]);
    expect(errorChainText(wrapped)).toBe('Signing in did not work: refused');
  });

  it('keeps a thrown string as the cause text', () => {
    expect(errorChainText(chained('Reading failed', 'plain words'))).toBe('Reading failed: plain words');
  });
});

describe('expected', () => {
  it('returns for a named code and for a named error class', () => {
    expect(() => expected(Object.assign(new Error('gone'), { code: 'ENOENT' }), 'ENOENT')).not.toThrow();
    expect(() => expected(new SyntaxError('bad json'), SyntaxError)).not.toThrow();
  });

  it('rethrows any other error unchanged', () => {
    const other = Object.assign(new Error('denied'), { code: 'EACCES' });
    expect(() => expected(other, 'ENOENT', SyntaxError)).toThrow(other);
    expect(() => expected('a string', 'ENOENT')).toThrow('a string');
  });
});

describe('withoutSecrets', () => {
  it('masks every secret and ends when a secret is empty', () => {
    expect(withoutSecrets('key abc and abc', ['abc', ''])).toBe('key *** and ***');
  });
});

describe('withoutSecrets in other forms', () => {
  it('masks a secret that is percent-encoded or escaped for JSON', () => {
    const secret = 'a b+c"d';
    const text = `form ${encodeURIComponent(secret)} and json ${JSON.stringify(secret)}`;
    expect(withoutSecrets(text, [secret])).not.toContain('b%2Bc');
    expect(withoutSecrets(text, [secret])).not.toContain('b+c');
  });
});

describe('whenSettled', () => {
  it('lets a continuation queued on it run as early as one queued on .catch', async () => {
    const order: string[] = [];
    const done = Promise.resolve();
    void done.catch((error) => { order.push(String(error)); }).then(() => order.push('catch'));
    void whenSettled(done).then(() => order.push('settled'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(['catch', 'settled']);
  });
});
