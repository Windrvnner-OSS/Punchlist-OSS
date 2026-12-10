/** Read, cache and return a page cited by a source (#1629). */
import { z } from 'zod';
import { ok, type Result } from '../../domain/result';
import type { PageView } from '../../ports';
import { dealMissing, defineAction } from '../action';
import { pageKeyFor } from '../conversations';
import { settled } from '../settled';
import type { Store } from '../store';

type PageRef = { doc: string; docId: string; loc: string };

/** Return an already-loaded page rather than a pending read or a failure. */
function shownPage(store: Store, key: string): PageView | null {
  const held = store.get().pages[key];
  const loaded = !!held && held !== 'loading' && held.kind !== 'failed' && held.kind !== 'missing';
  return loaded ? (held as PageView) : null;
}
const reading = new WeakMap<Store, Map<string, Promise<Result<PageView>>>>();

async function readDocumentPage(store: Store, dealId: string, ref: PageRef, key: string): Promise<Result<PageView>> {
  const cited = { doc: ref.doc, docId: ref.docId };
  const shown = shownPage(store, key);
  if (!shown) store.setPage(key, 'loading'); // A cached page stays until a successful replacement.
  const result = await settled(() => store.services.docs.page(dealId, cited, ref.loc));
  store.touchCached(); // opening a document loads it into the store
  // Distinguish missing files from failed reads when there is no cached page.
  if (result.ok) {
    store.setPage(key, result.value);
  } else if (!shown) {
    const kind = result.error.kind === 'notFound' ? 'missing' : 'failed';
    // biome-ignore lint/plugin: render-error allowance, area PR 8
    store.setPage(key, { kind, message: result.error.message });
  }
  return result;
}

/**
 * Read the page `ref.loc` cites, as the document holds it now, and cache its result.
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

const citedPageInput = z.object({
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
