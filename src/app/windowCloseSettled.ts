import { z } from 'zod';
import { ok } from '../domain/result';
import { closeDisposition, closeSettledInput, writeSettledQuestions } from './commands/closeSettled';
import type { Store } from './store';
import { windowWriteAdmission } from './windowWriteAdmission';

export const windowCloseSettled = z.strictObject({
  name: z.literal('CloseSettledQuestions'),
  input: closeSettledInput.strict(),
  base: z.literal('bulk').optional(),
});

export type WindowCloseRefusal = { kind: 'closeSettledRefused'; outcome: ReturnType<typeof closeDisposition> };

export async function dispatchWindowCloseSettled(
  store: Store, { input, base }: z.output<typeof windowCloseSettled>, live: () => boolean,
) {
  const admit = windowWriteAdmission(store, live);
  const { dealId, questionIds } = input;
  const scope = base === 'bulk' || questionIds.length !== 1 ? dealId : questionIds[0];
  const result = await writeSettledQuestions(store, input, 'close-settled-' + scope, admit);
  return result.ok ? ok({ kind: 'command' as const, ...result.value })
    : ok<WindowCloseRefusal>({ kind: 'closeSettledRefused', outcome: closeDisposition(result.error) });
}
