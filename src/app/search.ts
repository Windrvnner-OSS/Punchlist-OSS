/**
 * Search across the person's own deals: deals, findings, checklist items, the documents findings cite, and
 * questions. The search actions load unvisited deals' records first.
 */
import type { Store } from './store';
import type { TwinFocus } from './dealLabel';
import { type State, byQuestionNumber, byFindingDate, dealTwinLabels, myDeals } from './state';
import { plainCited } from '../domain/citedValue';
import { sourcePlaceKey } from '../domain/cite';
import { type Deal, type Finding, type Question } from '../domain/model';
import { wordStartSearch } from '../domain/words';
import { comparisonKey } from '../domain/names';
import type { Item } from '../domain/checklist';
import { oneLine } from '../domain/whitespace';

export type HitKind = 'deal' | 'finding' | 'item' | 'question' | 'document';
// The deal, its disambiguator and the place within the deal (for example, Q7 or p. 4).
interface Place {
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

const groupsByItems = new WeakMap<Record<string, Item>, Map<string, Item[]>>();
const itemKeys = new WeakMap<SearchItem, string>();

/** Group immutable checklist records in their original order (#2, #1889). */
function itemsByDeal(items: Record<string, Item>) {
  const cached = groupsByItems.get(items);
  if (cached) return cached;
  const groups = recordsByDeal(items);
  groupsByItems.set(items, groups);
  return groups;
}

function recordsByDeal<T extends { dealId: string }>(records: Record<string, T>) {
  const groups = new Map<string, T[]>();
  for (const record of Object.values(records)) {
    const group = groups.get(record.dealId);
    if (group) group.push(record);
    else groups.set(record.dealId, [record]);
  }
  return groups;
}

/** Every match, best first within its type, with checklist items after the other types. */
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
  return questions.filter((q) => [q.text, `q${q.n}`, plainCited(q.response)].some(matches)).map((q) => ({
    key: q.id, kind: 'question', title: q.text || `Q${q.n}`, ...inDeal(`Q${q.n}`),
  }));
}

function findingHits(findings: Finding[], matches: TextMatches, inDeal: InDeal): Hit[] {
  const hits: Hit[] = [];
  for (const finding of findings) {
    const matchingFinding = [finding.title, finding.workstream].some(matches)
      || finding.body.some((paragraph) => matches(plainCited(paragraph)));
    if (matchingFinding) {
      hits.push({ key: finding.id, kind: 'finding', title: finding.title, ...inDeal() });
    }
    const seen = new Set<string>();
    for (const source of finding.sources) {
      const key = sourcePlaceKey(source);
      if (seen.has(key) || !matches(source.doc)) continue;
      seen.add(key);
      hits.push(documentHit(`${finding.id}|${key}`, source, inDeal(source.loc ?? '')));
    }
  }
  return hits;
}

/** A deal hit with a short label and the full disambiguation label. */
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
    const at = oneLine(place);
    return {
      dealId: deal.id,
      where: [deal.name, twin, at].filter(Boolean).join(' · '),
      place: { deal: deal.name, twin: short, ...(focus && { focus }), at },
    };
  };
}

function checklistItems(state: State, dealId: string, own: SearchItem[] | undefined): SearchItem[] {
  if (own?.length) return own;
  const rows = state.checklists[dealId];
  return Array.isArray(rows) ? rows : [];
}

type TitleRanks = [Hit[], Hit[], Hit[]];

/** Fold a wording once for the lifetime of its record (#1889). */
function itemKey(item: SearchItem): string {
  const cached = itemKeys.get(item);
  if (cached !== undefined) return cached;
  const key = comparisonKey(item.text);
  itemKeys.set(item, key);
  return key;
}

function addItemHits(
  items: SearchItem[], dealId: string, rankOf: ReturnType<typeof wordStartSearch>['rankKey'],
  inDeal: InDeal, hits: TitleRanks,
) {
  let here: DealPlace | undefined;
  for (const item of items) {
    const rank = rankOf(itemKey(item));
    if (rank === 2) continue;
    const { where, place } = here ??= inDeal();
    hits[rank].push({ key: `item|${dealId}|${item.id}`, dealId, kind: 'item', title: item.text, where, place });
  }
}

/** Rank title starts first, then later word starts, then other fields. Keep record order within each rank. */
function gather(state: State, query: string, dealId?: string): Hit[] {
  const twinOf = dealTwinLabels(Object.values(state.deals));
  const deals = dealsToWalk(state, dealId);
  if (!query.trim()) return deals.map((deal) => dealHit(deal, twinOf));
  const { matches, rank, rankKey } = wordStartSearch(query);
  const hits: TitleRanks = [[], [], []];
  const items: TitleRanks = [[], [], []];
  const checklistByDeal = itemsByDeal(state.items);
  const findingsByDeal = recordsByDeal(state.findings);
  const questionsByDeal = recordsByDeal(state.questions);
  const add = (hit: Hit) => hits[rank(hit.title)].push(hit);
  for (const deal of deals) {
    const { id, name, target, counterparty, product, sector, technology } = deal;
    if ([name, target, counterparty, product, sector, technology].some(matches)) add(dealHit(deal, twinOf));
    const inDeal = hitLocation(deal, twinOf);
    for (const hit of findingHits((findingsByDeal.get(id) ?? []).sort(byFindingDate), matches, inDeal)) add(hit);
    for (const hit of questionHits((questionsByDeal.get(id) ?? []).sort(byQuestionNumber), matches, inDeal)) add(hit);
    addItemHits(checklistItems(state, id, checklistByDeal.get(id)), id, rankKey, inDeal, items);
  }
  return hits[0].concat(hits[1], hits[2], items[0], items[1], items[2]);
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
  const now = store.get();
  if (myDeals(now).some(({ id }) => now.dealLoad[id] === 'failed' || now.checklists[id] === 'failed')) {
    store.toast('Search is incomplete because some records could not be read.', 'warn');
  }
}
