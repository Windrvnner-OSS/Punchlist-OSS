import { expect, expectTypeOf, it } from 'vitest';
import { expectOk, failedResultMessage } from '../expectOk';

function checkValue(result: { ok: true; value: number } | { ok: false; error: unknown }): void {
  expectOk(result);
  expectTypeOf(result.value).toEqualTypeOf<number>();
  expect(result.value).toBe(42);
}

it('narrows the result and preserves its value', () => {
  checkValue({ ok: true, value: 42 });
});

it('reports the failure kind and message with optional context', () => {
  const result = { ok: false, error: { kind: 'invalid', message: 'bad input' } } as const;
  expect(() => expectOk(result, 'Import')).toThrow(/^Import: .*invalid.*bad input/);
});

it('shows the same full diagnostic as toMatchObject', () => {
  const error = {
    detail: { nested: { payload: { marker: 'deep marker' } } },
    cause: new Error('inner failure'),
    count: 42n,
    self: {} as object,
  };
  error.self = error;
  const result = { ok: false, error } as const;
  const message = expect(() => expectOk(result));
  for (const detail of ['deep marker', 'Error: inner failure', '42n', '[Circular']) {
    message.toThrow(detail);
  }
  expect(() => expectOk(result)).toThrow('expected an ok result but got a failed one:');
  expect(() => expect(result).toMatchObject({ ok: true })).toThrow(new Error(failedResultMessage(error)));
  expect(result).not.toMatchObject({ ok: true });
});
