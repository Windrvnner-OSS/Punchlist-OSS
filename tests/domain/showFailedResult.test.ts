import { expect, test } from 'vitest';

// tests/setup/showFailedResult.ts: a failed result expected to be ok fails with its error in the message
test('a failed result expected to be ok names its error kind and message', () => {
  const failed = { ok: false, error: { kind: 'invalid', message: 'A file name is required' } };
  expect(() => expect(failed).toMatchObject({ ok: true })).toThrow(/invalid.*A file name is required/);
});

test('an Error, a BigInt and a cycle in the error are shown, not replaced', () => {
  const cycle: Record<string, unknown> = { kind: 'loop' };
  cycle.self = cycle;
  const failures = [new Error('disk is full'), { size: 10n }, cycle];
  const shown = failures.map((error) => {
    try {
      expect({ ok: false, error }).toMatchObject({ ok: true });
    } catch (thrown) {
      return (thrown as Error).message;
    }
    return '';
  });
  expect(shown[0]).toContain('disk is full');
  expect(shown[1]).toContain('10n');
  expect(shown[2]).toContain('loop');
});

test('an ok result and a negated match behave as before', () => {
  expect({ ok: true, value: 1 }).toMatchObject({ ok: true, value: 1 });
  expect({ ok: false }).not.toMatchObject({ ok: true });
  expect(() => expect({ ok: true, value: 2 }).toMatchObject({ ok: true, value: 1 })).toThrow();
});
