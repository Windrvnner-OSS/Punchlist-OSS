import { inspect } from 'node:util';

type AssertableResult = { ok: true } | { ok: false; error: unknown };

export function failedResultMessage(error: unknown): string {
  return `expected an ok result but got a failed one: ${inspect(error, { depth: null })}`;
}

export function expectOk<T extends AssertableResult>(
  result: T,
  context?: unknown,
): asserts result is Extract<T, { ok: true }> {
  if (result.ok !== true) {
    const prefix = context ? `${String(context)}: ` : '';
    throw new Error(prefix + failedResultMessage(result.error));
  }
}
