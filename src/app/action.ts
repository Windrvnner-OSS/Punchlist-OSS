/**
 * An action is work that is not a change to a record (check everything, an import, an export, a question to the
 * model): a named function with a described input schema (the action parses its input with it) that returns its result
 * as data. Commands and actions share one catalog (catalog.ts). The public catalog returns the result to its caller.
 */
import type { z } from 'zod';
import { fail, notFound, type Result } from '../domain/result';
import { closestIssues } from './parseIssues';
import { settled } from './settled';
import type { Store } from './store';

export interface Action<I = unknown, In = I, D = unknown> {
  kind: 'action';
  name: string;
  /** one line, for a person: what the action does */
  description: string;
  /** True when the action can ask for approval before it runs */
  confirms: boolean;
  /** every field of the schema carries a `.describe(...)`, which `inputSchemaOf` hands on */
  input: z.ZodType<I, In>;
  output?: z.ZodType<D>;
  runParsed(store: Store, input: I, mode?: 'hosted', connection?: AbortSignal): Promise<Result<D>>;
  run(store: Store, input: I, mode?: 'hosted', connection?: AbortSignal): Promise<Result<D>>;
}

export const defineAction = <I, In, D>(action: Omit<Action<I, In, D>, 'kind' | 'runParsed'>): Action<I, In, D> =>
  ({
    ...action,
    kind: 'action',
    runParsed: (store, input, mode, connection) => settled(() => action.run(store, input, mode, connection)),
    run: (store, input, mode, connection) => settled(async () => {
      const parsed = action.input.safeParse(input);
      if (!parsed.success) return actionParseFailure(parsed.error);
      return action.run(store, parsed.data, mode, connection);
    }),
  });

export function actionParseFailure(error: z.ZodError, includePath = false): Result<never> {
  const issue = closestIssues(error.issues)[0];
  const kind = issue?.code === 'custom' ? 'rejected' : 'invalid';
  const message = issue?.message ?? 'Invalid action input';
  const fields = includePath && issue?.path.length ? { [issue.path.join('.')]: message } : undefined;
  return fail(kind === 'invalid' && fields ? { kind, message, fields } : { kind, message });
}

/** The refusal for a deal that is not in the store, or nothing when it is: no action starts work on it (#1642). */
export const dealMissing = (store: Store, dealId: string): Result<never> | undefined =>
  (Object.hasOwn(store.get().deals, dealId) ? undefined : fail(notFound('Deal not found', dealId)));
