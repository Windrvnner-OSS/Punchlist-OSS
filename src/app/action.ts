/**
 * An action is work that is not a change to a record (check everything, an import, an export, a question to the
 * model): a named function with a described, schema-validated input that returns its result as data. Commands and
 * actions share one catalog (catalog.ts). A window reacts to the result; a caller outside the window reads it.
 */
import type { z } from 'zod';
import type { Result } from '../domain/result';
import type { Store } from './store';

/** What an action hands back: plain data, a record or a list of records, never a view. */
export type Data = unknown;

export interface Action<I = unknown, In = I, D extends Data = Data> {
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

export const defineAction = <I, In, D extends Data>(action: Omit<Action<I, In, D>, 'kind'>): Action<I, In, D> =>
  ({ ...action, kind: 'action' });
