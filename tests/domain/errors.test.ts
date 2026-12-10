// The one way to wrap a caught error and the one way to ignore one: both keep what the error said.
import { describe, expect, it } from 'vitest';
import { chained, expected, whenSettled, withoutSecrets } from '../../src/domain/errors';
import {
  errorChainText, errorChainTextWithModel, errorText, failedAs, failedWith, ok, settled,
} from '../../src/domain/result';
import { auditScale } from '../fixtures/auditScale';
import { scaleQuestionText } from '../fixtures/qaScale';

const providerBody = 'Échec du modèle.\n  Réessayez après la vérification.';
const tagged = () => Object.assign(new Error(providerBody), { provider: 'Test service', model: 'test-model' });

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

describe('tagged result diagnostics', () => {
  const wrapped = chained('Drafting failed', tagged());
  const diagnostic = `Test service (test-model): Drafting failed: ${providerBody}`;

  it('finds the tag under nested plain wrappers', () => {
    const draftError = new Error('Drafting failed', { cause: tagged() });
    const commandError = new Error('Command failed', { cause: draftError });
    expect(errorChainTextWithModel(commandError))
      .toBe(`Test service (test-model): Command failed: Drafting failed: ${providerBody}`);
  });

  it('uses the first tag in a two-error cause chain without borrowing fields from the cause', () => {
    const error = Object.assign(new Error('Drafting failed', { cause: tagged() }), { model: 'draft-model' });
    expect(errorChainTextWithModel(error)).toBe(`draft-model: Drafting failed: ${providerBody}`);
  });

  it.each([
    ['provider only', { provider: 'Test service', model: 42 }, 'Test service: refused'],
    ['model only', { provider: 42, model: 'test-model' }, 'test-model: refused'],
  ])('formats a %s tag without printing non-string fields', (_label, fields, message) => {
    expect(errorChainTextWithModel(Object.assign(new Error('refused'), fields))).toBe(message);
  });

  it('visits each error in an untagged cause cycle only once', () => {
    const outer = new Error('Drafting failed');
    const inner = new Error('refused', { cause: outer });
    outer.cause = inner;
    expect(errorChainTextWithModel(outer)).toBe('Drafting failed: refused');
  });

  it('keeps the same tagged diagnostic for sparse settled failures across a deal', async () => {
    const failed = new Set([0, 1199, 2399]);
    const operations = auditScale(scaleQuestionText);
    const results = await Promise.all(operations.map((question, index) => settled(async () => {
      if (failed.has(index)) throw wrapped;
      return ok(question);
    })));
    expect(operations).toHaveLength(2400);
    expect(results).toEqual(operations.map((question, index) => failed.has(index)
      ? { ok: false, error: { kind: 'failed', message: diagnostic } }
      : ok(question)));
  });

  it('keeps the tagged diagnostic in failedAs and failedWith without changing their kinds', () => {
    const message = `Could not draft: ${diagnostic}`;
    expect(failedAs('invalid', 'Could not draft', wrapped)).toEqual({ ok: false, error: { kind: 'invalid', message } });
    expect(failedWith('Could not draft', wrapped)).toEqual({ ok: false, error: { kind: 'failed', message } });
  });
});

describe('errorText', () => {
  it('keeps the fields of a cyclic driver record, including shared references and bigint values', () => {
    const detail = { path: 'lease.pdf' };
    const record = { code: 'EIO', detail, repeated: detail, bytes: 9007199254740993n, self: {} };
    record.self = record;
    expect(errorText(record)).toBe(
      '{"code":"EIO","detail":{"path":"lease.pdf"},"repeated":{"path":"lease.pdf"},'
      + '"bytes":"9007199254740993","self":"[Circular]"}',
    );
  });

  it('keeps the fields of a bigint record even without a cycle', () => {
    expect(errorText({ bytes: 100n })).toBe('{"bytes":"100"}');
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

  it('copies the provider and model so the outer error can render both', () => {
    const cause = tagged();
    const wrapped = chained('Drafting failed', cause);
    expect(wrapped.cause).toBe(cause);
    expect(errorChainTextWithModel(wrapped)).toBe(`Test service (test-model): Drafting failed: ${providerBody}`);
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

  it('walks aggregate members after the cause, once each, through a cycle', () => {
    const shared = new Error('shared detail');
    const group = new AggregateError([shared, new Error('second', { cause: shared })], 'group', { cause: shared });
    group.errors.push(group);
    const text = errorChainText(group);
    expect(text).toContain('group');
    expect(text).toContain('second');
    expect(text.split('shared detail').length - 1).toBe(1);
  });
});
