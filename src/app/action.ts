/**
 * An action is work that is not a change to a record (check everything, an import, an export, a question to the
 * model): a named function with a described input schema (a caller parses its input with it) that returns its result
 * as data. Commands and actions share one catalog (catalog.ts). A window reacts to the result; a caller outside the
 * window reads it.
 */
import type { z } from 'zod';
import type { Result } from '../domain/result';
import type { Store } from './store';

export interface Action<I = unknown, In = I, D = unknown> {
  kind: 'action';
  name: string;
  /** one line, for a person: what the action does */
  description: string;
  /** true when the window may ask the person first, in the app's own confirm, before the action runs */
  confirms: boolean;
  /** every field of the schema carries a `.describe(...)`, which `inputSchemaOf` hands on */
  input: z.ZodType<I, In>;
  run(store: Store, input: I): Promise<Result<D>>;
}

export const defineAction = <I, In, D>(action: Omit<Action<I, In, D>, 'kind'>): Action<I, In, D> =>
  ({ ...action, kind: 'action' });
