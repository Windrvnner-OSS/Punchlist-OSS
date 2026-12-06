import { z } from 'zod';
import { dealMissing, defineAction } from '../action';

const range = z.object({
  first: z.number().int().positive().describe('The first one-based position in the range'),
  last: z.number().int().positive().describe('The last one-based position in the range, inclusive'),
});

export const ReadSheet = defineAction({
  name: 'ReadSheet',
  description: 'Read spreadsheet cells and formatting. Ranges past rowCount or columnCount return a typed invalid '
    + 'refusal. Page within rowCount and columnCount. Returned cells carry their resolved style, including '
    + 'synthesized citation cells and merge anchors, which use the row default, then the column default, then style 0.',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal whose spreadsheet is read'),
    doc: z.string().min(1).describe('The name of the document'),
    docId: z.string().min(1).describe('The permanent id of the document'),
    sheet: z.string().optional().describe('The worksheet name, ignoring case'),
    rows: range.optional().describe('The inclusive row range, defaulting to all rows'),
    columns: range.optional().describe('The inclusive column range, defaulting to all columns'),
    loc: z.string().optional().describe('The cited cell, such as "Reserves!C14"'),
  }),
  run: async (store, { dealId, doc, docId, ...options }) =>
    dealMissing(store, dealId) ?? store.services.docs.readSheet(dealId, { doc, docId }, options),
});
