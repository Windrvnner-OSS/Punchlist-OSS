/** What the import actions share (#1627). */
import type { z } from 'zod';
import type { Store } from '../store';

/**
 * The input of the Undo an apply's operation recorded, read by the revert command's own schema: it names what the
 * operation wrote, so counts taken from it hold even when another change landed between a preview and its apply.
 */
export function recordedUndo<Written>(
  store: Store, opId: string, revert: { input: z.ZodType<Written, unknown> },
): Written {
  return revert.input.parse(store.get().ops[opId]?.inverse?.input);
}
