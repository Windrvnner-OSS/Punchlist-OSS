import { isOwnFiles, type Deal, type Source } from '../domain/model';
import { conversationDocs, findDoc, type Scope } from './conversations';
import type { State } from './state';
import type { Store } from './store';

/**
 * Open a record's source in reading mode: in the document list when it is listed there, on its own otherwise.
 * Returns false, with a toast, when the source's deal has been deleted.
 */
export function openRecordSource(store: Store, scope: Scope, src: Source): boolean {
  if (src.dealId && !isOwnFiles(src.dealId) && !store.get().deals[src.dealId]) {
    store.toast('That deal has been deleted, so its documents can’t be opened', 'warn');
    return false;
  }
  const listed = findDoc(conversationDocs(store.get(), scope), src);
  if (listed >= 0) {
    store.ui({ doc: listed, docAside: null });
    return true;
  }
  const docAside = {
    doc: src.doc, docId: src.docId, dealId: src.dealId, loc: src.loc || '', from: 'From the record', quote: src.quote,
  };
  store.ui({ doc: null, docAside });
  return true;
}

/** The documents reading mode steps through, the open one, and its deal. */
export function readingState(state: State, scope: Scope, deal: Deal | null | undefined) {
  const docs = conversationDocs(state, scope);
  const { doc, docAside } = state.ui;
  const open = docAside ?? (doc != null && docs[doc] ? docs[doc] : null);
  // across deals, the citation says which deal its document is in
  const readDeal = open ? open.dealId ?? deal?.id : undefined;
  // Reading mode is on only while there is a document to show: an index left over from a list that has since changed,
  // or a document of a deal that has been deleted, closes it rather than leaving the layout folded around nothing.
  const indexGone = doc != null && !docAside && !docs[doc];
  const dealGone = !!open && (!readDeal || (!state.deals[readDeal] && !isOwnFiles(readDeal)));
  return { docs, open, readDeal, stale: indexGone || dealGone };
}

/** Close reading mode once its document is gone. */
export function closeStaleReading(store: Store, stale: boolean): void {
  if (stale) store.ui({ doc: null, docAside: null });
}
