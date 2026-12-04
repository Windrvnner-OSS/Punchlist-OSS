import { docKey, type Source } from '../domain/model';
import { convKey, type Scope } from './conversationScope';
import type { State } from './state';

/** A reading-list entry with its citation, origin, and optional passage to mark on the page. */
export interface DocRef {
  doc: string;
  docId: string;
  loc: string;
  from: string;
  ask?: string;
  dealId?: string;
  quote?: string;
}

function pageKey(loc: string) {
  const page = /p\.\s*(\d+)/.exec(loc);
  if (page) return 'p. ' + page[1];
  const sheet = /^([^!]+)!/.exec(loc);
  return sheet ? sheet[1] : loc;
}

/**
 * The reading list follows the finding's sources, the question's response or draft, or the deal's answers.
 * Follow-ups on a finding or question open their citations separately (ui.docAside).
 */
export function conversationDocs(state: State, scope: Scope): DocRef[] {
  const out: (DocRef & { page: string; locs: string[] })[] = [];
  const add = (source: Source, from: string, ask?: string) => {
    const page = pageKey(source.loc || '');
    const existing = out.find((doc) => docKey(doc) === docKey(source) && doc.page === page);
    if (existing) {
      if (source.loc && !existing.locs.includes(source.loc)) {
        existing.locs.push(source.loc);
        existing.loc = existing.locs.join(' · ');
      }
      // Two citations naming different passages on one page leave the page unmarked.
      if (existing.quote !== source.quote) delete existing.quote;
      return;
    }
    const quote = source.quote ? { quote: source.quote } : {};
    out.push({
      doc: source.doc, docId: source.docId, dealId: source.dealId, loc: source.loc || '', from, ask, page,
      locs: source.loc ? [source.loc] : [], ...quote,
    });
  };
  if (scope.kind === 'finding') {
    for (const source of state.findings[scope.findingId]?.sources ?? []) add(source, 'From the finding');
    return out;
  }
  if (scope.kind === 'question') {
    const question = state.questions[scope.questionId];
    const sources = question?.response ? question.provenance?.sources : question?.draft?.sources;
    for (const source of sources ?? []) add(source, question?.response ? 'From the response' : 'From the draft');
    return out;
  }
  (state.threads[convKey(scope)] ?? []).forEach((message, index, all) => {
    if (message.role !== 'ai') return;
    const previous = all[index - 1];
    const ask = previous?.role === 'me' ? previous.text : undefined;
    for (const source of message.sources ?? []) add(source, `From answer ${Math.floor(index / 2) + 1}`, ask);
  });
  return out;
}

/** Where a source sits in the list, or -1 when it is not part of it. */
export const findDoc = (docs: DocRef[], source: Source) => docs.findIndex((doc) =>
  docKey(doc) === docKey(source) && pageKey(doc.loc.split(' · ')[0]) === pageKey(source.loc || ''));
export const docIndex = (docs: DocRef[], source: Source) => Math.max(0, findDoc(docs, source));
