import { isOwnFiles, type Source } from '../domain/model';
import { conversationDocs, findDoc, type Scope } from './conversations';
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
