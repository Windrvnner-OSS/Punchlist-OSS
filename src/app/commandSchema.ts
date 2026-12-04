/** The JSON Schema of a command's or action's input, generated from its zod schema, for a caller outside the window. */
import { z } from 'zod';
import type { CatalogEntry } from './catalog';

export const inputSchemaOf = (entry: Pick<CatalogEntry, 'input'>): object =>
  z.toJSONSchema(entry.input, { io: 'input' });
