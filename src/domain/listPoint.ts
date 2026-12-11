import { z } from 'zod';
import { ISO } from './timestampSchema';

/**
 * An issues-list point linked to a finding. The file ID (`doc`) comes from the file's bytes, so the same file has
 * the same ID on every PC and a revised file gets a different ID even if its name (`list`) stays the same.
 * The point keeps its original number and words. Its import time (`at`) does not distinguish marks made on
 * different PCs for the same list.
 */
export const ListPoint = z.object({
  doc: z.string().min(1).describe('The id of the issues list\'s file'),
  list: z.string().describe('The issues list\'s file name'),
  n: z.string().describe('The point\'s number in the list, as the list writes it'),
  text: z.string().describe('The point\'s words'),
  at: ISO.optional().describe('When the list was brought in'),
  createdRepeat: z.number().int().nonnegative().optional().describe('The repeat ordinal that created the finding'),
}).loose();
export type ListPoint = z.infer<typeof ListPoint>;
