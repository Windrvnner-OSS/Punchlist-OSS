import type { RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { useAppState, useStore, lastInput } from './hooks';
import type { Store } from '../app/store';
import { FindingOpening } from './findings';
import { dealIdOf, conversationDocs, findDoc, scopeValid, type Scope } from '../app/conversations';
import { isOwnFiles, type Deal, type Question, type Source } from '../domain/model';
import { type State, isReading } from '../app/state';
import { DocPanel } from './docPanel';
import { windowCatalog } from '../app/windowCatalog';
import { NotHere, QuestionOpening, Trail } from './recordPageParts';

/** What reading mode shows in this conversation: the documents it steps through, the open one and the deal it is in. */
function readingState(state: State, scope: Scope, deal: Deal | null | undefined) {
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

/**
 * Opening a document from the conversation. A source that is part of what is under review opens in the list; one
 * cited only by a follow-up answer opens on its own. `opener`: what had the focus when the document was opened by
 * keyboard; closing the document goes back to it. Opened with the mouse, nothing is moved.
 */
function useDocOpener(store: Store, scope: Scope) {
  const opener = useRef<HTMLElement | null>(null);
  const openDoc = (src: Source) => {
    if (src.dealId && !isOwnFiles(src.dealId) && !store.get().deals[src.dealId]) {
      store.toast('That deal has been deleted, so its documents can’t be opened', 'warn');
      return;
    }
    if (!isReading(store.get().ui)) {
      opener.current = lastInput.kind === 'key' ? document.activeElement as HTMLElement | null : null;
    }
    const listed = findDoc(conversationDocs(store.get(), scope), src);
    if (listed >= 0) {
      store.ui({ doc: listed, docAside: null, side: null });
      return;
    }
    const from = 'From the record';
    const aside = {
      doc: src.doc, docId: src.docId, dealId: src.dealId, loc: src.loc || '', from, quote: src.quote,
    };
    store.ui({ doc: null, side: null, docAside: aside });
  };
  return { opener, openDoc };
}

/**
 * Reading mode is a class on the page. Closing a document opened by keyboard puts the focus back where it was, on the
 * phrase it was opened from.
 */
function useReadingFocus(open: boolean, opener: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    document.body.classList.toggle('reading', open);
    return () => document.body.classList.remove('reading');
  }, [open]);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (wasOpen.current && !open && lastInput.kind === 'key') focusOpener(opener.current);
    wasOpen.current = open;
  }, [open]);
}

/** Back on the phrase, without its popup over the answer again; only while nothing else has taken the focus. */
function focusOpener(el: HTMLElement | null) {
  const focused = document.activeElement;
  const free = !focused || focused === document.body;
  if (!el?.isConnected || !free) return;
  el.focus({ preventScroll: true });
  el.closest('.ref')?.classList.add('nopop');
}

export function RecordPage({ scope }: { scope: Scope }) {
  const store = useStore();
  const state = useAppState();
  const dealId = dealIdOf(scope);
  const deal = dealId === undefined ? null : state.deals[dealId];
  useEffect(() => {
    if (dealId !== undefined) void windowCatalog(store).dispatch({ name: 'LoadDeal', input: { dealId, view: 'full' } });
  }, [dealId ?? '']);
  const { docs, open, readDeal, stale } = readingState(state, scope, deal);
  useLayoutEffect(() => {
    if (stale) store.ui({ doc: null, docAside: null });
  }, [stale]);
  const { opener, openDoc } = useDocOpener(store, scope);
  useReadingFocus(!!open, opener);
  const fromList = checklistOrigin(state);
  const trail = <Trail scope={scope} deal={deal} backToList={fromList?.back} />;
  const valid = scopeValid(state, scope);
  if (valid !== true) return <NotHere scope={scope} deal={deal} loading={valid === 'loading'} trail={trail} />;
  const question = scope.kind === 'question' ? state.questions[scope.questionId] : null;
  return (
    <div class={`chatwrap ${open ? 'withdoc' : ''}`}>
      <div class={open ? 'reading-pane glass' : 'reading-pane'}>
        <div class="chat">
          <div class="chathead">{trail}</div>
          <Opening scope={scope} deal={deal} question={question} checklistItem={fromList?.item}
            onOpen={openDoc} />
        </div>
      </div>
      {open && readDeal && !stale && <DocPanel dealId={readDeal} docs={docs}
        index={state.ui.docAside ? null : state.ui.doc} aside={state.ui.docAside} headed={isDocumentPage(scope)} />}
    </div>
  );
}

/**
 * A document opened from the Checklist: the trail leads back there, and the item it was opened for is named
 */
function checklistOrigin(state: State) {
  const aside = state.ui.docAside;
  return aside?.back && aside.item !== undefined ? aside : null;
}

/** A conversation asked from a deal's pages or from Home, rather than about one finding or question. */
const isDocumentPage = (scope: Scope) => scope.kind === 'deal' || scope.kind === 'all';

/**
 * The top of the conversation: the heading screen readers find on a deal's or Home's conversations, the Checklist
 * item a document was opened for (until something is asked), and the finding or question it is about.
 */
function Opening({ scope, deal, question, checklistItem, onOpen }: {
  scope: Scope; deal: Deal | null | undefined; question: Question | null | undefined; checklistItem?: string;
  onOpen: (src: Source) => void;
}) {
  return (
    <>
      {isDocumentPage(scope) && <h1 class="sr-only">{deal?.name ?? 'Documents'}</h1>}
      {checklistItem !== undefined && <div class="opening" id="from-item">
        <div class="lbl">Checklist Item</div><p class="qtxt">{checklistItem}</p>
      </div>}
      {scope.kind === 'finding' && <FindingOpening dealId={scope.dealId} findingId={scope.findingId} onOpen={onOpen} />}
      {question && <QuestionOpening question={question} onOpen={onOpen} />}
    </>
  );
}
