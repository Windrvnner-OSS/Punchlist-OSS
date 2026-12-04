/**
 * How citations are grouped, ordered and counted wherever they are shown (#950): the reading-mode document list,
 * a cited phrase's pop and a finding's list of sources, the source chips under an answer, a finding or a question,
 * and whether an attached file can be added to a finding's sources. The screens only show what these return.
 */
import { pageOf, splitCited } from '../domain/cite';
import { docKey, type Finding, type Source } from '../domain/model';
import type { DocRef } from './conversations';
import type { DocPlaceRef, DraftRef } from '../ports';

export { pageOf };

/** Each passage with its cited sources, in marker order. */
export function citedPassages(text: string, sources: Source[]) {
  return splitCited(text, sources.length).map((part) => ({
    text: part.text,
    /** a sentence labelled absent: the documents do not support it, so it cites nothing */
    ...(part.absent ? { absent: true as const } : {}),
    sources: part.refs.map((number) => sources[number - 1]).filter(Boolean),
  }));
}

/** Up to this many documents a pop lists them all; beyond it, with somewhere to send the rest, it lists POP_SHOWN. */
export const POP_ALL = 4;
/** How many documents a capped pop lists before "N more". */
export const POP_SHOWN = 3;

/** One document's citations: its first citation, its places joined ("p. 41, p. 44"), each place once, and the quote
 * of its first citation. */
export interface DocumentSources {
  doc: Source;
  /** the places as one line, each once, without empty places */
  places: string;
  /** the first citation's quote as stored, for a pop's excerpt; none when that citation has no text in its quote */
  excerpt?: string;
  /** a citation's quote could not be confirmed in the document (`Source.quoteUnconfirmed`) */
  unconfirmed?: true;
  /** every citation of the document, in order */
  items: Source[];
  /** the first citation of each place, an unplaced one included, in order */
  pages: Source[];
}

/** The first of each group of items that share a key, in order. */
function firstOfEach<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Sources by document, in the order each document is first cited, told apart by id rather than by name. */
export function byDocument(sources: Source[]): DocumentSources[] {
  const out = new Map<string, DocumentSources>();
  for (const source of sources) {
    const group = out.get(docKey(source));
    if (group) group.items.push(source);
    else out.set(docKey(source), { doc: source, places: '', items: [source], pages: [] });
  }
  for (const group of out.values()) {
    group.places = [...new Set(group.items.map((x) => x.loc).filter(Boolean))].join(', ');
    group.pages = firstOfEach(group.items, (x) => x.loc);
    group.excerpt = group.doc.quote?.trim() ? group.doc.quote : undefined;
    if (group.items.some((source) => source.quoteUnconfirmed)) group.unconfirmed = true;
  }
  return [...out.values()];
}

/** Sources from no more documents than a pop shows: shown in full as chips rather than as a list. */
export const fewDocuments = (sources: Source[]) => byDocument(sources).length <= POP_ALL;

/** The documents a cited phrase's pop lists, and whether the rest are left to "N more" elsewhere. */
export function popDocuments(sources: Source[], canShowMore: boolean) {
  const docs = byDocument(sources);
  const capped = canShowMore && docs.length > POP_ALL;
  return { docs, capped, shown: capped ? docs.slice(0, POP_SHOWN) : docs, more: docs.length - POP_SHOWN };
}

/** One chip per page cited, in order: the first citation of each document and place. */
export const sourceChips = (sources: Source[]) => firstOfEach(sources, (x) => `${docKey(x)}|${x.loc}`);

/** An entry of the reading list, with its place in it; -1 for a document opened on its own. */
export interface MenuItem { x: DocRef; i: number }
/** A document in the reading-mode list: its entries in list order, and the same entries in page order. */
export interface MenuGroup { key: string; ref: DocRef; items: MenuItem[]; pages: MenuItem[] }
/** What cited the documents below a heading, and the documents. */
export interface MenuSection { key: string; title: string; groups: MenuGroup[] }

/** A place's page number, for ordering; a place with none ("cl. 7.2", "Ops!F12") goes last. */
const pageNo = (loc: string) => pageOf(loc) ?? Number.MAX_SAFE_INTEGER;
/** What cited it, as a heading: the question that was asked, or the finding / draft / response. */
const heading = (x: DocRef) => x.ask ?? x.from.replace(/^From /, '').replace(/^./, (c) => c.toUpperCase());

function menuGroups(items: MenuItem[]): MenuGroup[] {
  const out = new Map<string, MenuGroup>();
  for (const item of items) {
    const key = docKey(item.x);
    const group = out.get(key) ?? { key, ref: item.x, items: [], pages: [] };
    out.set(key, group);
    group.items.push(item);
  }
  for (const group of out.values()) group.pages = [...group.items].sort((a, b) => pageNo(a.x.loc) - pageNo(b.x.loc));
  return [...out.values()];
}

/**
 * The reading-mode document list: grouped by what cited the documents (the question asked, or the finding, draft or
 * response), each document once with its pages, and a document opened from a follow-up answer in a group of its own.
 */
export function menuSections(docs: DocRef[], aside: DocRef | null): MenuSection[] {
  const buckets = new Map<string, { title: string; items: MenuItem[] }>();
  docs.forEach((x, i) => {
    const bucket = buckets.get(x.from) ?? { title: heading(x), items: [] };
    buckets.set(x.from, bucket);
    bucket.items.push({ x, i });
  });
  const sections = [...buckets].map(([key, b]) => ({ key, title: b.title, groups: menuGroups(b.items) }));
  if (aside) sections.push({ key: 'aside', title: heading(aside), groups: menuGroups([{ x: aside, i: -1 }]) });
  return sections;
}

export interface ReadingMenuGroup extends MenuGroup {
  selected: boolean;
  pickIndex: number;
  singlePage: boolean;
}

function readingMenuGroup(group: MenuGroup, current: number): ReadingMenuGroup {
  const selected = group.items.some((item) => item.i === current);
  const pickIndex = selected ? current : group.pages[0].i;
  return { ...group, selected, pickIndex, singlePage: group.pages.length === 1 };
}

/** Reading menu sections with the selected row and the page picked by each row. */
export function readingMenu(docs: DocRef[], index: number | null, aside: DocRef | null) {
  const current = aside ? -1 : index ?? 0;
  const sections = menuSections(docs, aside).map((section) => ({
    ...section, groups: section.groups.map((group) => readingMenuGroup(group, current)),
  }));
  return { sections, current, multipleSections: sections.length > 1 };
}

/** Alternate names once, in copy order, with every full path kept for the tooltip. */
export function alternateDocumentPlaces(all: DocPlaceRef[]) {
  if (all.length < 2) return null;
  const [first, ...rest] = all;
  const names = [...new Set(rest.map((place) =>
    place.folder === first.folder ? place.name : place.folder.split('/').pop() || place.folder))];
  const paths = rest.map((place) => [...place.folder.split('/').filter(Boolean), place.name]);
  const singleName = names.length === 1 ? names[0] : null;
  return { count: names.length, names, singleName, paths };
}

/** Document navigation and the open citation's position in the list. */
export function readingNavigation(docs: DocRef[], index: number | null, aside: DocRef | null) {
  const total = docs.length;
  const canStep = aside ? total > 0 : total > 1;
  const position = !aside && canStep ? { number: (index ?? 0) + 1, total } : null;
  return { canStep, position };
}

/** A document's drafts as shown: none unless it has an earlier or later draft. */
export const shownDrafts = (drafts: DraftRef[] | undefined) => (drafts && drafts.length > 1 ? drafts : []);

/** The first draft entry for the open document. */
export const currentDraft = (drafts: DraftRef[], docId: string) => drafts.find((draft) => draft.docId === docId);

/** The chosen current draft when a different family member is open (#1802). */
export function newerThan(drafts: DraftRef[], docId: string): DraftRef | null {
  if (!currentDraft(drafts, docId)) return null;
  return drafts.find((draft) => draft.docId !== docId && draft.current && !draft.gone) ?? null;
}

/** Whether the document is among the finding's sources: the same document, not merely the same name. */
export const inSources = (finding: Pick<Finding, 'sources'>, docId: string) =>
  finding.sources.some((source) => docKey(source) === docId);

/**
 * Whether a file attached or sent under a finding can be added to its sources: it has finished attaching and is not
 * among them already.
 */
export function canAddToSources<F extends Pick<Finding, 'sources'>>(
  finding: F | null | undefined,
  file: { doc?: string; docId?: string; state?: 'pending' | 'done' },
): finding is F {
  if (!finding || file.state === 'pending' || !file.doc || !file.docId) return false;
  return !inSources(finding, file.docId);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Apr 15", or with the year "Apr 15, 2026"; a draft whose folder has no date is named by its folder */
export const draftDate = (d: DraftRef, year = false) => {
  const m = d.date ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(d.date) : null;
  return m ? `${MONTHS[+m[2] - 1]} ${+m[3]}${year ? `, ${m[1]}` : ''}` : d.folder.split('/').pop() || d.folder;
};
