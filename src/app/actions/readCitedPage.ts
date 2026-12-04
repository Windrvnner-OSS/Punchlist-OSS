/** A page a source cites, read from its document and handed back as data (#1629). */
import { z } from 'zod';
import type { Result } from '../../domain/result';
import type { PageView } from '../../ports';
import { dealMissing, defineAction } from '../action';
import { settled } from '../settled';
import type { Store } from '../store';

/**
 * Read the page `ref.loc` cites. It always reads: unlike `loadPage` it does not look at the pages already kept in
 * state, so a caller outside the window gets the page as the document holds it now.
 */
export async function readPage(
  store: Store,
  dealId: string,
  ref: { doc: string; docId: string; loc: string },
): Promise<Result<PageView>> {
  const cited = { doc: ref.doc, docId: ref.docId };
  const result = await settled(() => store.services.docs.page(dealId, cited, ref.loc.split(' · ')[0]));
  store.touchCached(); // opening a document loads it into the store
  return result;
}

export const citedPageInput = z.object({
  dealId: z.string().min(1).describe('The deal whose document is read'),
  doc: z.string().min(1).describe('The name of the document'),
  docId: z.string().min(1).describe('The permanent id of the document'),
  loc: z.string().min(1).describe('Where in the document, such as "p. 7" or "Reserves!C14"'),
});

export const ReadCitedPage = defineAction({
  name: 'ReadCitedPage',
  description: 'Read the page of a document that a source cites',
  confirms: false,
  input: citedPageInput,
  run: async (store, input) => dealMissing(store, input.dealId) ?? readPage(store, input.dealId, input),
});
