/**
 * Search across the person's own deals: deals, findings, checklist items, the documents findings cite, and
 * questions. Pure over state; the palette loads unvisited deals' records first.
 */
import type { Store } from './store';
import type { TwinFocus } from './dealLabel';
import { type State, dealQuestions, dealFindings, dealTwinLabels, myDeals } from './state';
import { findingTextWithoutNumericMarkers } from '../domain/cite';
import { docKey, type Deal, type Finding, type Question } from '../domain/model';
import { prepareWordText, wordStartSearch, type WordText } from '../domain/words';
import type { Item } from '../domain/checklist';

export type HitKind = 'deal' | 'finding' | 'item' | 'question' | 'document';
// The deal, its disambiguator and the place within the deal (for example, Q7 or p. 4).
export interface Place {
  deal: string;
  twin: string;
  focus?: TwinFocus;
  at: string;
}

export interface Hit {
  key: string;
  /** the deal the match is in (the deal itself, for a deal hit) */
  dealId: string;
  kind: HitKind;
  title: string;
  where: string;
  tip?: string;
  place?: Place;
  doc?: { doc: string; docId: string };
  /** a document hit's location exactly as the finding cites it: `place.at` is spaced for display (#1629) */
  loc?: string;
}
/**
 * How many hits a page of a search holds. A type can match thousands (a broad word across deals of 2,000 checklist
 * items), so a search is read a page at a time, never all at once.
 */
export const GROUP_PAGE = 50;

type SearchItem = { id: string; text: string };

/** Keep each checklist item's prepared text while its record is unchanged (#1889). */
const preparedItems = new WeakMap<SearchItem, WordText>();

function searchText(item: SearchItem): WordText {
  const held = preparedItems.get(item);
  if (held) return held;
  const prepared = prepareWordText(item.text);
  preparedItems.set(item, prepared);
  return prepared;
}

/** Each deal's items, gathered once for as long as the items stand as they are, in the deal's own order. */
const byDeal = new WeakMap<object, Map<string, Item[]>>();

function itemsByDeal(items: Record<string, Item>) {
  const held = byDeal.get(items);
  if (held) return held;
  const groups = new Map<string, Item[]>();
  for (const item of Object.values(items)) {
    const group = groups.get(item.dealId);
    if (group) group.push(item);
    else groups.set(item.dealId, [item]);
  }
  byDeal.set(items, groups);
  return groups;
}

/** Every match, best first within its type (titles that start with the query, then a word that does, then the rest), checklist items after the other types. */
export const allHits = (s: State, query: string, dealId?: string): Hit[] => gather(s, query, dealId);

/** The deals a search walks: the person's own, or only the one named (none when it is not the person's own). */
const dealsToWalk = (s: State, dealId?: string) => myDeals(s).filter((deal) => !dealId || deal.id === dealId);

/**
 * A document a finding cites, as a hit. `loc` keeps the citation's own wording: `place.at` has its spaces collapsed for
 * display, which would point a sheet name with two spaces at another sheet (#1629).
 */
function documentHit(
  key: string,
  src: { doc: string; docId: string; loc?: string },
  shown: Pick<Hit, 'dealId' | 'where' | 'place'>,
): Hit {
  return {
    key,
    kind: 'document',
    title: src.doc,
    ...shown,
    doc: { doc: src.doc, docId: src.docId },
    ...(src.loc && { loc: src.loc }),
  };
}

type DealPlace = Pick<Hit, 'dealId' | 'where' | 'place'>;
type InDeal = (place?: string) => DealPlace;
type TextMatches = (text: string) => boolean;

/** Match within each field, including the displayed question number (#1889). */
function questionHits(questions: Question[], matches: TextMatches, inDeal: InDeal): Hit[] {
  return questions.filter((q) => [q.text, `q${q.n}`, q.response].some(matches)).map((q) => ({
    key: q.id, kind: 'question', title: q.text || `Q${q.n}`, ...inDeal(`Q${q.n}`),
  }));
}

function findingHits(findings: Finding[], matches: TextMatches, inDeal: InDeal): Hit[] {
  const hits: Hit[] = [];
  for (const finding of findings) {
    if ([finding.title, finding.workstream].some(matches)
      || finding.body.some((paragraph) => matches(findingTextWithoutNumericMarkers([paragraph])))) {
      hits.push({ key: finding.id, kind: 'finding', title: finding.title, ...inDeal() });
    }
    const seen = new Set<string>();
    for (const source of finding.sources) {
      const key = `${docKey(source)}|${source.loc ?? ''}`;
      if (seen.has(key) || !matches(source.doc)) continue;
      seen.add(key);
      hits.push(documentHit(`${finding.id}|${key}`, source, inDeal(source.loc ?? '')));
    }
  }
  return hits;
}

/** A deal as a hit: the sidebar's second line, and the hover that gives both of two deals' names. */
function dealHit(d: Deal, twinOf: ReturnType<typeof dealTwinLabels>): Hit {
  return {
    key: d.id, dealId: d.id, kind: 'deal', title: d.name, where: twinOf(d, true) || d.sector,
    tip: twinOf(d) || d.sector,
  };
}

/** Work out twin labels only when a hit in a deal needs to show them. */
function hitLocation(deal: Deal, twinOf: ReturnType<typeof dealTwinLabels>): InDeal {
  let twins: [string, string, TwinFocus?] | undefined;
  return (place = '') => {
    const [twin, short, focus] = twins ??= [twinOf(deal), twinOf(deal, true), twinOf(deal, 'focus')];
    const at = place.replace(/\s+/g, ' ').trim();
    return {
      dealId: deal.id,
      where: [deal.name, twin, at].filter(Boolean).join(' · '),
      place: { deal: deal.name, twin: short, ...(focus && { focus }), at },
    };
  };
}

function checklistItems(state: State, dealId: string): SearchItem[] {
  const own = itemsByDeal(state.items).get(dealId);
  if (own?.length) return own;
  const rows = state.checklists[dealId];
  return Array.isArray(rows) ? rows : [];
}

type TitleRanks = [Hit[], Hit[], Hit[]];

function addItemHits(
  state: State, dealId: string, rankOf: ReturnType<typeof wordStartSearch>['rank'], inDeal: InDeal, hits: TitleRanks,
) {
  let here: DealPlace | undefined;
  for (const item of checklistItems(state, dealId)) {
    const rank = rankOf(searchText(item));
    if (rank === 2) continue;
    hits[rank].push({ key: `item|${dealId}|${item.id}`, kind: 'item', title: item.text, ...(here ??= inDeal()) });
  }
}

/** Rank title starts first, then later word starts, then other fields. Keep record order within each rank. */
function gather(state: State, query: string, dealId?: string): Hit[] {
  const twinOf = dealTwinLabels(Object.values(state.deals));
  const deals = dealsToWalk(state, dealId);
  if (!query.trim()) return deals.map((deal) => dealHit(deal, twinOf));
  const { matches, rank } = wordStartSearch(query);
  const hits: TitleRanks = [[], [], []];
  const items: TitleRanks = [[], [], []];
  const add = (hit: Hit) => hits[rank(hit.title)].push(hit);
  for (const deal of deals) {
    const { id, name, target, counterparty, product, sector, technology } = deal;
    if ([name, target, counterparty, product, sector, technology].some(matches)) add(dealHit(deal, twinOf));
    const inDeal = hitLocation(deal, twinOf);
    for (const hit of findingHits(dealFindings(state, id), matches, inDeal)) add(hit);
    for (const hit of questionHits(dealQuestions(state, id), matches, inDeal)) add(hit);
    addItemHits(state, id, rank, inDeal, items);
  }
  return [...hits.flat(), ...items.flat()];
}

/** Load one deal's records for search, and its check's items too when it has none of its own (no AI calls). */
export async function loadDealForSearch(store: Store, dealId: string) {
  await store.loadDeal(dealId, { gaps: false });
  const s = store.get();
  const hasItems = Object.values(s.items).some((item) => item.dealId === dealId);
  if (s.deals[dealId] && !Array.isArray(s.checklists[dealId]) && !hasItems) await store.refreshChecklist(dealId);
}

/**
 * Load the records of every deal not yet visited, so search covers them. No AI calls. A deal with no checklist items of its
 * own has its check's items read too, once, so they can be found as well.
 */
export async function loadAllForSearch(store: Store) {
  await Promise.all(myDeals(store.get()).map((deal) => loadDealForSearch(store, deal.id)));
  // Prepare each item's text while the person starts typing, not for each keystroke.
  const now = store.get();
  if (myDeals(now).some(({ id }) => now.dealLoad[id] === 'failed' || now.checklists[id] === 'failed')) {
    store.toast('Search is incomplete because some records could not be read.', 'warn');
  }
  for (const deal of myDeals(now)) {
    for (const item of checklistItems(now, deal.id)) searchText(item);
  }
}
