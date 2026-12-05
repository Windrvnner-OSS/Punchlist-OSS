/** A search of one deal's findings, checklist, Q&A and cited documents, a page of hits at a time, as data (#1629). */
import { z } from 'zod';
import { fail, notFound, ok, type Failure, type Result } from '../../domain/result';
import { dealMissing, defineAction } from '../action';
import type { State } from '../state';
import { DEAL_LOAD_FAILED } from '../dealLoadFailed';
import type { Store } from '../store';
import { isMine } from '../commands/members';
import { allHits, GROUP_PAGE, loadDealForSearch, type Hit, type HitKind } from '../search';

export interface FoundHit {
  kind: HitKind;
  key: string;
  title: string;
  where: string;
  /** A deal hit's full label, the one the window showed on hover. */
  tip?: string;
  at?: string;
  doc?: { doc: string; docId: string };
  /** For a document hit: whether the document is loaded in the store right now (the search's "cached" mark). */
  cached?: boolean;
}

interface Found {
  total: number;
  counts: Record<HitKind, number>;
  page: number;
  pageSize: number;
  hits: FoundHit[];
}

/** A hit as data: a document hit carries its document and place, so `ReadCitedPage` can read the page. */
export const foundHit = (hit: Hit, state: Pick<State, 'cached'>): FoundHit => ({
  kind: hit.kind,
  key: hit.key,
  title: hit.title,
  where: hit.where,
  ...(hit.tip && { tip: hit.tip }),
  ...((hit.loc ?? hit.place?.at) && { at: hit.loc ?? hit.place?.at }),
  ...(hit.doc && { doc: hit.doc }),
  ...(hit.doc?.docId && { cached: Boolean(state.cached[hit.doc.docId]) }),
});

/** How many hits of each kind the whole result holds, whatever page is asked for (the window's per-type counts). */
export function hitCounts(hits: Hit[]): Record<HitKind, number> {
  const counts: Record<HitKind, number> = { deal: 0, finding: 0, item: 0, question: 0, document: 0 };
  for (const hit of hits) counts[hit.kind]++;
  return counts;
}

/** A deal with items of its own is searched without the service's checklist rows (as `gather` lists them). */
const hasOwnItems = (state: State, dealId: string) => Object.values(state.items).some((item) => item.dealId === dealId);

/** A read that failed is not an empty search: the records, or the checklist items, could not be read. */
export function unreadFailure(store: Store, dealId: string): Failure | undefined {
  const state = store.get();
  if (state.dealLoad[dealId] !== 'loaded') return { kind: 'unreachable', message: DEAL_LOAD_FAILED };
  if (hasOwnItems(state, dealId)) return undefined;
  const checklistFailure = state.checklistFailures[dealId];
  return checklistFailure ? { kind: 'failed', message: checklistFailure } : undefined;
}

export const SearchDeal = defineAction({
  name: 'SearchDeal',
  description: 'Search a deal\'s findings, checklist, Q&A and the documents its findings cite',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal to search'),
    query: z.string().describe('Phrase from a word start. Spaces and punctuation count, but case and accents do not.'),
    page: z.number().int().min(1).optional().describe('Which page of hits, counted from 1; the first when left out'),
  }),
  run: async (store, input): Promise<Result<Found>> => {
    const missing = dealMissing(store, input.dealId);
    if (missing) return missing;
    // the window searches only the person's own deals (others are joined through Add deal)
    if (!isMine(store.get(), input.dealId)) return fail(notFound('This deal is not in your deals', input.dealId));
    await loadDealForSearch(store, input.dealId);
    // the window's load reads the checklist once; a failed read is read again here, so a recovered service is searched
    const needsRows = !hasOwnItems(store.get(), input.dealId);
    if (needsRows && store.get().checklists[input.dealId] === 'failed') await store.refreshChecklist(input.dealId);
    const unread = unreadFailure(store, input.dealId);
    if (unread) return fail(unread);
    const page = input.page ?? 1;
    // an empty query matches every record in the window's search, which lists deals; here it matches nothing
    const hits = input.query.trim() ? allHits(store.get(), input.query, input.dealId) : [];
    const first = (page - 1) * GROUP_PAGE;
    const shown = hits.slice(first, first + GROUP_PAGE).map((hit) => foundHit(hit, store.get()));
    return ok({ total: hits.length, counts: hitCounts(hits), page, pageSize: GROUP_PAGE, hits: shown });
  },
});
