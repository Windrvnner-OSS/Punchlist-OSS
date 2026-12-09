/** Only codes issued during this command can make a model reply unusable. */
import { AsyncLocalStorage } from 'node:async_hooks';

const issued = new AsyncLocalStorage<Set<string>>();

export const withFenceCodes = <Value>(work: () => Value): Value => issued.run(new Set(), work);

export function fencedCommand<Args extends unknown[], Value>(work: (...args: Args) => Value) {
  return (...args: Args): Value => withFenceCodes(() => work(...args));
}

export function issueFenceCode(code: string): void {
  issued.getStore()?.add(code);
}

// asData uses a lowercase v4 UUID and asStableData uses 32 lowercase hex digits.
const FENCE_CODE = /(?=([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|[0-9a-f]{32}))/g;

// The lookahead also detects an issued code pasted directly against other text.
export function fenceCodeReason(reply: string | undefined): string | false {
  const codes = issued.getStore();
  if (!codes?.size || !reply) return false;
  const echoed = new Set<string>();
  for (const [, code] of reply.matchAll(FENCE_CODE)) {
    if (codes.has(code)) echoed.add(JSON.stringify(code));
  }
  if (!echoed.size) return false;
  return `\n\nYour last reply contained the fence code ${[...echoed].join(', ')}. `
    + 'A code on a BEGIN or END line only marks where text starts and ends. It is not a name or a source. '
    + 'Send the reply again without those codes.';
}
