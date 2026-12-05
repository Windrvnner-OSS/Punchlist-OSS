/**
 * Conversations: a person's own working threads with the AI. Never a record: kept in
 * the person's own files in the shared folder (the window's store is only a cache), keyed by scope. An answer is applied only to the pending
 * message it was requested for, so navigating, retrying or deleting mid-flight
 * cannot misplace it.
 */
import type { Store } from './store';
import type { Scope } from './conversationScope';

export { stopAnswer } from './chatResearch';
export { conversationDocs, docIndex, findDoc, type DocRef } from './conversationDocs';
export { answerText, withoutFindingLinks } from './threads';
export { submitConversation, type ConversationSubmission, type ConversationReceipt } from './conversationIntake';
export { convKey, dealIdOf, filesDealOf, scopeHash, scopeOfKey, scopeValid, type Scope } from './conversationScope';
import { readPage } from './actions/readCitedPage';
import type { DocRef } from './conversationDocs';
import type { State } from './state';
import { docKey } from '../domain/model';
import { FINDING_LINKS, pageOf } from '../domain/cite';

export function scopeOfRoute(r: State['ui']['route']): Scope | null {
  if (r.name === 'chat') {
    return r.dealId ? { kind: 'deal', dealId: r.dealId, conv: r.conv } : { kind: 'all', conv: r.conv };
  }
  if (r.name === 'finding') return { kind: 'finding', dealId: r.dealId, findingId: r.findingId };
  if (r.name === 'question') return { kind: 'question', dealId: r.dealId, questionId: r.questionId };
  return null;
}

export { pastConversations, type PastConversation } from './pastConversations';

/** A brief paragraph in order: its plain text as strings, and each finding link as its match. */
export function briefParts(paragraph: string): (string | RegExpMatchArray)[] {
  const parts: (string | RegExpMatchArray)[] = [];
  let start = 0;
  for (const link of paragraph.matchAll(FINDING_LINKS)) {
    parts.push(paragraph.slice(start, link.index), link);
    start = link.index + link[0].length;
  }
  return [...parts, paragraph.slice(start)].filter((part) => part !== '');
}


/** The page a citation names in its first location. */
export const citedPageOf = (loc: string): number | null => pageOf(loc.split(' · ')[0]);

/** The quote to mark on the page shown: only the page the citation names (its first location) carries it. */
export const quoteForPage = (ref: { loc: string; quote?: string }, shown: number | null): string | undefined =>
  shown !== null && shown === citedPageOf(ref.loc) ? ref.quote : undefined;

export function findCitingPage(docs: DocRef[], current: DocRef, page: number): number {
  return docs.findIndex((doc) => docKey(doc) === docKey(current) && citedPageOf(doc.loc) === page);
}

export function findDraftEntry(docs: DocRef[], docId: string): number {
  return docs.findIndex((doc) => doc.docId === docId);
}

/** Coordinates inside the sheet preview, when the citation identifies a cell. */
export function sheetCitation(cell: string | undefined): { column: string; row: number } | null {
  const match = cell ? /^([A-Z]+)(\d+)$/.exec(cell) : null;
  return match ? { column: match[1], row: Number(match[2]) } : null;
}

export const pageKeyFor = (dealId: string, ref: { doc: string; docId: string; loc: string }) => `${dealId}|${docKey(ref)}|${ref.loc}`;
type PageReference = { doc: string; docId: string; loc: string };
const pendingPages = new WeakMap<Store, Map<string, Promise<void>>>();

/** Load a page for reading mode; cached in state so the panel is a pure view. */
export function loadPage(store: Store, dealId: string, ref: PageReference, retry = false): Promise<void> {
  const key = pageKeyFor(dealId, ref);
  const pending = pendingPages.get(store) ?? new Map<string, Promise<void>>();
  const reading = pending.get(key);
  if (reading) return reading;
  const current = store.get().pages[key];
  if (current === 'loading' || (current && current.kind !== 'failed' && !(retry && current.kind === 'missing'))) {
    return Promise.resolve();
  }
  const read = Promise.resolve().then(() => readWindowPage(store, dealId, ref, key)).finally(() => pending.delete(key));
  pending.set(key, read);
  pendingPages.set(store, pending);
  store.setPage(key, 'loading');
  return read;
}

async function readWindowPage(store: Store, dealId: string, ref: PageReference, key: string) {
  const result = await readPage(store, dealId, ref);
  if (result.ok) store.setPage(key, result.value);
  else {
    const kind = result.error.kind === 'notFound' ? 'missing' : 'failed';
    store.setPage(key, { kind, message: result.error.message });
  }
}
