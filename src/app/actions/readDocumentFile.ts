import { z } from 'zod';
import { dealMissing, defineAction } from '../action';

export const ReadDocumentFile = defineAction({
  name: 'ReadDocumentFile',
  description: 'Read the local PDF for a deal document',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal whose document is read'),
    doc: z.string().min(1).describe('The name of the document'),
    docId: z.string().min(1).describe('The permanent id of the document'),
    page: z.number().int().positive().optional().describe('The one-based PDF page, defaulting to 1'),
  }),
  run: async (store, { dealId, doc, docId, page }) =>
    dealMissing(store, dealId) ?? store.services.docs.readDocumentFile(dealId, { doc, docId }, page),
});
