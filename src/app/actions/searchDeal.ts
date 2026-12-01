/** A search of one deal's findings, checklist, Q&A and cited documents, a page of hits at a time, as data (#1629). */
import { z } from 'zod';
import { fail, notFound, ok, type Result } from '../../domain/result';
import { dealMissing, defineAction } from '../action';
import { isMine } from '../commands/members';
import { allHits, fold, GROUP_PAGE, loadDealForSearch, type Hit, type HitKind } from '../search';

interface FoundHit {
  kind: HitKind;
  key: string;
  title: string;
  where: string;
  at?: string;
  doc?: { doc: string; docId: string };
}

interface Found {
  total: number;
  page: number;
  pageSize: number;
  hits: FoundHit[];
}

/** A hit as data: a document hit carries its document and place, so `ReadCitedPage` can read the page. */
const foundHit = (hit: Hit): FoundHit => ({
  kind: hit.kind,
  key: hit.key,
  title: hit.title,
  where: hit.where,
  ...(hit.place?.at && { at: hit.place.at }),
  ...(hit.doc && { doc: hit.doc }),
});

export const SearchDeal = defineAction({
  name: 'SearchDeal',
  description: 'Search a deal\'s findings, checklist, Q&A and the documents its findings cite',
  confirms: false,
  input: z.object({
    dealId: z.string().min(1).describe('The deal to search'),
    query: z.string().describe('The words to look for, whatever their case or accents'),
    page: z.number().int().min(1).optional().describe('Which page of hits, counted from 1; the first when left out'),
  }),
  run: async (store, input): Promise<Result<Found>> => {
    const missing = dealMissing(store, input.dealId);
    if (missing) return missing;
    // the window searches only the person's own deals (others are joined through Add deal)
    if (!isMine(store.get(), input.dealId)) return fail(notFound('This deal is not in your deals', input.dealId));
    await loadDealForSearch(store, input.dealId);
    const page = input.page ?? 1;
    // an empty query matches every record in the window's search, which lists deals; here it matches nothing
    const hits = fold(input.query) ? allHits(store.get(), input.query, input.dealId) : [];
    const first = (page - 1) * GROUP_PAGE;
    const shown = hits.slice(first, first + GROUP_PAGE).map(foundHit);
    return ok({ total: hits.length, page, pageSize: GROUP_PAGE, hits: shown });
  },
});
