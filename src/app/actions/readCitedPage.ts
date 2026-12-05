/** A page a source cites, read from its document, kept for the window, and handed back as data (#1629). */
import { z } from 'zod';
import { ok, type Result } from '../../domain/result';
import type { PageView } from '../../ports';
import { dealMissing, defineAction } from '../action';
import { pageKeyFor } from '../conversations';
import { settled } from '../settled';
import type { Store } from '../store';

type PageRef = { doc: string; docId: string; loc: string };

/** The page the window already shows, if the key holds a loaded one rather than a placeholder or an error. */
function shownPage(store: Store, key: string): PageView | null {
  const held = store.get().pages[key];
  const loaded = !!held && held !== 'loading' && held.kind !== 'failed' && held.kind !== 'missing';
  return loaded ? (held as PageView) : null;
}
const reading = new WeakMap<Store, Map<string, Promise<Result<PageView>>>>();

async function readDocumentPage(store: Store, dealId: string, ref: PageRef, key: string): Promise<Result<PageView>> {
  const cited = { doc: ref.doc, docId: ref.docId };
  const shown = shownPage(store, key);
  if (!shown) store.setPage(key, 'loading'); // a retry shows the placeholder; a page already shown stays until replaced
  const result = await settled(() => store.services.docs.page(dealId, cited, ref.loc.split(' · ')[0]));
  store.touchCached(); // opening a document loads it into the store
  // the window shows what state holds: the page, or why there is none (a missing file apart from a failed read)
  if (result.ok) {
    store.setPage(key, result.value);
  } else if (!shown) {
    const kind = result.error.kind === 'notFound' ? 'missing' : 'failed';
    store.setPage(key, { kind, message: result.error.message });
  }
  return result;
}

/**
 * Read the page `ref.loc` cites, as the document holds it now, and keep the outcome in state for the window.
 * A read of the same page already under way is joined rather than repeated; an empty `loc` is the first page.
 */
export function readPage(store: Store, dealId: string, ref: PageRef): Promise<Result<PageView>> {
  const key = pageKeyFor(dealId, ref);
  const pending = reading.get(store) ?? new Map<string, Promise<Result<PageView>>>();
  reading.set(store, pending);
  const joined = pending.get(key);
  if (joined) return joined;
  const read = readDocumentPage(store, dealId, ref, key).finally(() => pending.delete(key));
  pending.set(key, read);
  return read;
}

export const citedPageInput = z.object({
  dealId: z.string().min(1).describe('The deal whose document is read'),
  doc: z.string().min(1).describe('The name of the document'),
  docId: z.string().min(1).describe('The permanent id of the document'),
  loc: z.string().describe('Where in the document, such as "p. 7" or "Reserves!C14"; empty for the first page'),
  reuse: z.boolean().optional()
    .describe('True to hand back the page already held for this place instead of reading the document again'),
});

export const ReadCitedPage = defineAction({
  name: 'ReadCitedPage',
  description: 'Read the page of a document that a source cites',
  confirms: false,
  input: citedPageInput,
  async run(store, input) {
    const missing = dealMissing(store, input.dealId);
    if (missing) return missing;
    const held = input.reuse ? shownPage(store, pageKeyFor(input.dealId, input)) : null;
    return held ? ok(held) : readPage(store, input.dealId, input);
  },
});
