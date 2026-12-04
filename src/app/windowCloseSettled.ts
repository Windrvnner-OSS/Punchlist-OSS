import { z } from 'zod';
import { fail, notFound, ok } from '../domain/result';
import { closeDisposition, closeSettledInput, writeSettledQuestions } from './commands/closeSettled';
import type { Store } from './store';

export const windowCloseSettled = z.strictObject({
  name: z.literal('CloseSettledQuestions'),
  input: closeSettledInput.strict(),
  base: z.literal('bulk').optional(),
});

export type WindowCloseRefusal = { kind: 'closeSettledRefused'; outcome: ReturnType<typeof closeDisposition> };

export async function dispatchWindowCloseSettled(
  store: Store, { input, base }: z.output<typeof windowCloseSettled>, live: () => boolean,
) {
  const actor = store.get().user?.name;
  const admit = () => {
    if (!live()) return fail(notFound('Catalog session is no longer available'));
    if (store.get().user?.name !== actor) return fail({ kind: 'conflict', message: 'Sign-in changed' });
  };
  const { dealId, questionIds } = input;
  const scope = base === 'bulk' || questionIds.length !== 1 ? dealId : questionIds[0];
  const result = await writeSettledQuestions(store, input, 'close-settled-' + scope, admit);
  return result.ok ? ok({ kind: 'command' as const, ...result.value })
    : ok<WindowCloseRefusal>({ kind: 'closeSettledRefused', outcome: closeDisposition(result.error) });
}
