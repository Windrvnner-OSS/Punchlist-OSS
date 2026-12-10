import { inspect } from 'node:util';
import { chai } from 'vitest';

type Expected = { ok?: unknown } | null | undefined;
type Received = { ok?: unknown; error?: unknown } | null | undefined;

/**
 * toMatchObject({ ok: true }) on a failed result prints only `ok: false` and `{ …(2) }`, which hides the error
 * kind and message. A failed result expected to be ok now fails with the whole error in the message.
 */
chai.Assertion.overwriteMethod('toMatchObject', (original: (...args: unknown[]) => unknown) => {
  return function toMatchObjectShowingError(this: object, ...args: unknown[]) {
    const received = chai.util.flag(this, 'object') as Received;
    const expected = args[0] as Expected;
    const negated = chai.util.flag(this, 'negate') === true;
    if (!negated && expected?.ok === true && received?.ok === false) {
      throw new Error(`expected an ok result but got a failed one: ${inspect(received.error, { depth: null })}`);
    }
    return original.apply(this, args);
  };
});
