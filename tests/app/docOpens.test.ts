// @vitest-environment node
// Reading mode counts each time a document is opened, so a citation clicked again can return to its cited page.
import { describe, it, expect } from 'vitest';
import { recoveryApp } from './recoveryKit';

const aside = { doc: 'Report.pdf', docId: 'doc_1', loc: 'p. 41', from: 'From the conversation' };

describe('Store.ui counts document opens', () => {
  it('counts every patch that sets a document, the first listed one included, as one more open', () => {
    const { store } = recoveryApp();
    expect(store.get().ui.docOpens).toBe(0);
    store.ui({ doc: 0 });
    store.ui({ doc: 0 });
    expect(store.get().ui.docOpens).toBe(2);
  });

  it('counts a document opened on its own and a patch given as a function', () => {
    const { store } = recoveryApp();
    store.ui({ doc: null, docAside: aside });
    store.ui(() => ({ doc: 3 }));
    expect(store.get().ui.docOpens).toBe(2);
  });

  it('does not count closing a document or changing something else', () => {
    const { store } = recoveryApp();
    store.ui({ doc: 1 });
    store.ui({ doc: null, docAside: null });
    store.ui({ side: null });
    expect(store.get().ui.docOpens).toBe(1);
  });
});
