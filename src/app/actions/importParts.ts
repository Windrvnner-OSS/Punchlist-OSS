/** What the import actions share (#1627). */
import { z } from 'zod';
import type { Store } from '../store';

export { paged as pagedPreview } from './reads';

export const ImportPath = z.string().min(1).describe('The full path of the import file');

/** A paste of no words holds no list, and so nothing to import. */
export const hasWords = (text: string) => text.trim() !== '';

/** Whether `at` is a position in a list of `length` entries. */
export const isPosition = (at: number, length: number) => Number.isInteger(at) && at >= 0 && at < length;

/** The refusal of a choice that names no position, item, rewording or finding that the preview returned. */
export const NOT_IN_PREVIEW = 'A choice names something the preview did not return';

/**
 * The input of the Undo an apply's operation recorded, read by the revert command's own schema: it names what the
 * operation wrote, so counts taken from it hold even when another change landed between a preview and its apply.
 */
export function recordedUndo<Written>(
  store: Store, opId: string, revert: { input: z.ZodType<Written, unknown> },
): Written {
  return revert.input.parse(store.get().ops[opId]?.inverse?.input);
}
