import { control } from '../control';
import { FamilyLink } from '../domain/familyLink';
import type { Source } from '../domain/model';
import type { Loaded } from '../ports';
import { fold, searchTerms, tokens } from '../domain/words';
import type { Sent } from './agent';
import type { DocRecord } from './documents';
import { applyFamilyLinks, type LinkRead } from './familyLinks';
import { automaticFamilies, type Draft } from './families';
import { ATTACHED, roomPath, shownPath } from './roomPath';
import { shortNamesIn } from './shortNames';

type PathInputs = Pick<DocRecord, 'docId' | 'folder' | 'rel' | 'name'>;
type Place = Pick<PathInputs, 'folder' | 'rel'>;
type Snapshot = (PathInputs & { copies: Place[] })[];

export function snapshotOf(records: DocRecord[]): Snapshot {
  return records.map(({ docId, folder, rel, name, copies }) => ({
    docId, folder, rel, name, copies: (copies ?? []).map(({ folder, rel }) => ({ folder, rel })),
  }));
}

function samePlace(left: Place, right: Place): boolean {
  return left.folder === right.folder && left.rel === right.rel;
}

export function sameSnapshot(previous: Snapshot, records: DocRecord[]): boolean {
  return previous.length === records.length && previous.every((saved, index) => {
    const record = records[index];
    const copies = record.copies;
    return saved.docId === record.docId && saved.name === record.name && samePlace(saved, record)
      && saved.copies.length === (copies?.length ?? 0)
      && saved.copies.every((copy, position) => samePlace(copy, copies![position]));
  });
}

export function sameParts(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index]);
}

export function pathMemo(derive = shownPath) {
  const paths = new Map<string, PathInputs & { room: string; value: string }>();
  return (record: PathInputs, room: string) => {
    const { docId, folder, rel, name } = record;
    const saved = paths.get(docId);
    if (saved && samePlace(saved, record) && saved.name === name && saved.room === room) return saved.value;
    const value = derive(record, room);
    paths.set(docId, { docId, folder, rel, name, room, value });
    return value;
  };
}

// The fallback slot uses the record alone when no local word index is available (#1889).
type Slot = 'named' | 'told' | 'fallback';
type ShortNames = ReadonlyMap<string, string[]> | undefined;
type Tokenize = (text: string, shorts: ShortNames) => Set<string>;

type SavedWords = { parts: string[]; shorts: ShortNames; value: Set<string> };

export function wordsMemo(derive: Tokenize) {
  const slots = new Map<Slot, Map<string, SavedWords>>();
  return (slot: Slot, docId: string, parts: string[], shorts: ShortNames) => {
    const entries = slots.get(slot) ?? new Map<string, SavedWords>();
    const saved = entries.get(docId);
    if (saved && saved.shorts === shorts && sameParts(saved.parts, parts)) return saved.value;
    const value = derive(parts.join(' '), shorts);
    entries.set(docId, { parts: [...parts], shorts, value });
    slots.set(slot, entries);
    return value;
  };
}

/**
 * The documents a search also scores on what the fast model said of them (summary and search terms, title weight),
 * and, for a document this PC has not read yet, its shared most-used words.
 */
export function describedWords(
  records: DocRecord[], indexed: (docId: string) => boolean,
  memo: ReturnType<typeof wordsMemo>, shorts: ShortNames,
): { docId: string; named: Set<string> }[] {
  return records.flatMap((rec) => {
    const read = indexed(rec.docId);
    if (read && !rec.summary && !rec.keywords?.length) return [];
    const parts = [rec.summary ?? '', ...(rec.keywords ?? []), ...(read ? [] : rec.words ?? [])];
    return [{ docId: rec.docId, named: memo('told', rec.docId, parts, shorts) }];
  });
}

type KindLink = { id: string; rev: number; inConflict: boolean; read?: LinkRead };
type DraftLink = KindLink & Pick<LinkRead['link'], 'docId' | 'mode' | 'family' | 'current'>;

export function kindLinks(reads: LinkRead[]): KindLink[] {
  return reads.map(kindLink);
}

function kindLink(read: LinkRead): KindLink {
  const { link, inConflict } = read;
  const frozen = Object.isFrozen(read) && Object.isFrozen(link);
  return { id: link.id, rev: link.rev, inConflict, read: frozen ? read : undefined };
}

function sameKindLink(saved: KindLink, read: LinkRead): boolean {
  if (saved.read === read) return true;
  const { link, inConflict } = read;
  return saved.id === link.id && saved.rev === link.rev && saved.inConflict === inConflict;
}

export function sameKindLinks(saved: KindLink[], links: LinkRead[]): boolean {
  return saved.length === links.length && saved.every((entry, index) => sameKindLink(entry, links[index]));
}

function sameDraftLinks(saved: DraftLink[], links: LinkRead[]): boolean {
  return saved.length === links.length && saved.every((entry, index) => {
    const read = links[index];
    if (entry.read === read) return true;
    const { docId, mode, family, current } = read.link;
    return sameKindLink(entry, read) && entry.docId === docId && entry.mode === mode
      && entry.family === family && entry.current === current;
  });
}

type GoneDraft = Pick<Draft, 'docId' | 'path'>;

function draftPath(record: DocRecord): GoneDraft {
  return { docId: record.docId, path: roomPath(record) };
}

function sameGone(saved: GoneDraft[], gone: DocRecord[]): boolean {
  return saved.length === gone.length && saved.every(({ docId, path }, index) => {
    const record = gone[index];
    return docId === record.docId && path === roomPath(record);
  });
}

// Grouping reads the live snapshot (docId, folder, rel, name), gone docId and path,
// and the links' docId, mode, family, current, id, rev and inConflict.
function draftsMemo() {
  type Entry = {
    snapshot: Snapshot; gone: GoneDraft[]; links: DraftLink[]; value: ReturnType<typeof applyFamilyLinks>;
  };
  // Search passes the deal's full snapshot (kept by identity). A tree lists only the documents this PC has sighted,
  // plus gone drafts, so it keeps its own entry and compares its records by value; neither evicts the other.
  const entries = new Map<'search' | 'tree', Entry>();
  return (snapshot: Snapshot | undefined, records: DocRecord[], links: LinkRead[], gone: DocRecord[]) => {
    const slot = snapshot ? 'search' : 'tree';
    const saved = entries.get(slot);
    const sameRecords = saved && (snapshot ? saved.snapshot === snapshot : sameSnapshot(saved.snapshot, records));
    if (sameRecords && sameGone(saved.gone, gone) && sameDraftLinks(saved.links, links)) return saved.value;
    const gonePaths = gone.map(draftPath);
    const drafts = [...records.map(draftPath), ...gonePaths.map((draft) => ({ ...draft, gone: true }))];
    const value = applyFamilyLinks(automaticFamilies(drafts), drafts, links);
    const inputs = links.map((read) => ({ ...read.link, ...kindLink(read) }));
    entries.set(slot, { snapshot: snapshot ?? snapshotOf(records), gone: gonePaths, links: inputs, value });
    return value;
  };
}

type ParsedLink = { rev: number; data: unknown; inConflict: boolean; read?: LinkRead };

function parseLinkRow(row: Loaded, saved?: ParsedLink): ParsedLink {
  const { rev, envelope: { data } } = row;
  const inConflict = !!row.conflict;
  if (saved?.rev === rev && saved.data === data && saved.inConflict === inConflict) return saved;
  const parsed = FamilyLink.safeParse({ ...(data as object | undefined), rev });
  const read = parsed.success ? Object.freeze({ link: Object.freeze(parsed.data), inConflict }) : undefined;
  return { rev, data, inConflict, read };
}

/** #1802: The repository exposes the head's data object. A new version replaces it rather than editing it. */
export function familyLinksReader(peek: (dealId: string) => Loaded[] | null) {
  const deals = new Map<string, { parsed: Map<string, ParsedLink>; reads: LinkRead[] }>();
  return (dealId: string): LinkRead[] | null => {
    const rows = peek(dealId);
    if (rows === null) return null;
    const previous = deals.get(dealId);
    const parsed = new Map<string, ParsedLink>();
    const reads: LinkRead[] = [];
    for (const row of rows) {
      const entry = parseLinkRow(row, previous?.parsed.get(row.id));
      parsed.set(row.id, entry);
      if (entry.read) reads.push(entry.read);
    }
    const old = previous?.reads;
    const same = old?.length === reads.length && reads.every((read, index) => read === old[index]);
    if (!same) Object.freeze(reads);
    return rememberDeal(deals, dealId, { parsed, reads: same ? old : reads }).reads;
  };
}

type CleanPairs = ReadonlyMap<string, string | false | null>;

function cleanRecords(pairs: CleanPairs, records: DocRecord[]): Map<string, DocRecord> {
  const byId = new Map(records.map((record) => [record.docId, record]));
  const cleans = new Map<string, DocRecord>();
  for (const [id, cleanId] of pairs) {
    const clean = cleanId ? byId.get(cleanId) : undefined;
    if (clean) cleans.set(id, clean);
  }
  return cleans;
}

/** #1802: Each blackline kinds entry keeps its clean record lookup. Records can be edited in place. */
export function cleanRecordsMemo(pairs: CleanPairs) {
  let previous: DocRecord[] | undefined;
  let cleans: Map<string, DocRecord>;
  return (records: DocRecord[]) => {
    if (previous?.length === records.length && previous.every((record, index) => record === records[index])) {
      return cleans;
    }
    previous = [...records];
    cleans = cleanRecords(pairs, records);
    return cleans;
  };
}

/** Put each missing clean draft just before its first blackline, without reordering the original records. */
export function withCleanRecords(records: DocRecord[], cleans: ReadonlyMap<string, DocRecord>): DocRecord[] {
  if (!cleans.size) return records;
  const seen = new Set(records);
  const out: DocRecord[] = [];
  for (const record of records) {
    const clean = cleans.get(record.docId);
    if (clean && !seen.has(clean)) {
      out.push(clean);
      seen.add(clean);
    }
    out.push(record);
  }
  return out;
}

/** Whether a cited document is a main source of its deal, rather than secondary blackline evidence (#1802). */
export function hasMainSource(
  sent: Sent[], source: Source, secondaryOf: (dealId: string) => Set<string>,
): boolean {
  const secondary = new Map<string, Set<string>>();
  function forDeal(dealId: string) {
    const saved = secondary.get(dealId);
    if (saved) return saved;
    const ids = secondaryOf(dealId);
    secondary.set(dealId, ids);
    return ids;
  }
  return sent.some((entry) => entry.rec.docId === source.docId
    && (!source.dealId || source.dealId === entry.dealId) && !forDeal(entry.dealId).has(source.docId));
}

export function rememberDeal<Value>(
  deals: Map<string, Value>, dealId: string, value: Value,
  max = control.limits.searchMemoMax, kept = control.limits.searchMemoKept,
): Value {
  deals.set(dealId, value);
  if (deals.size > max) {
    for (const id of [...deals.keys()].slice(0, -kept)) deals.delete(id);
  }
  return value;
}

/** #1587: Library abbreviations expand to the first long name in their synonym group. */
const abbreviation = /^[A-Z][A-Z0-9&]*[A-Z0-9]s?$/;
const libraryShort: Record<string, string> = Object.fromEntries(control.lists.synonyms.flatMap((group) => {
  const long = group.find((name) => /\s/.test(name) || !abbreviation.test(name));
  return long ? group.filter((name) => name !== long && abbreviation.test(name)).map((name) => [name, long]) : [];
}));
const shortKey = (key: string) => fold(tokens(key).join(''));

function expandWords(text: string, shorts: ShortNames): Set<string> {
  const out = new Set<string>();
  for (const word of searchTerms(text)) {
    out.add(word);
    for (const long of shorts?.get(word) ?? []) out.add(long);
  }
  return out;
}

function dealMemo() {
  return {
    path: pathMemo(), words: wordsMemo(expandWords), drafts: draftsMemo(),
    snapshot: undefined as Snapshot | undefined, ids: new Set<string>(),
  };
}

/** Search memo decision: compare actual inputs because journal records can be edited in place. */
export function searchMemo() {
  const deals = new Map<string, ReturnType<typeof dealMemo>>();
  const get = (dealId: string) => deals.get(dealId) ?? rememberDeal(deals, dealId, dealMemo());
  function fullSnapshot(dealId: string, records: DocRecord[]): Snapshot {
    let memo = get(dealId);
    const previous = memo.snapshot;
    if (previous && sameSnapshot(previous, records)) return previous;
    const ids = new Set(records.map(({ docId }) => docId));
    if (previous?.some(({ docId }) => !ids.has(docId))) memo = rememberDeal(deals, dealId, dealMemo());
    memo.ids = ids;
    memo.snapshot = snapshotOf(records);
    return memo.snapshot;
  }
  function whereIn(dealId: string, attachedRoom: () => string) {
    let room: string | undefined;
    return (record: PathInputs) => {
      const shownRoom = record.folder === ATTACHED ? room ??= attachedRoom() : '';
      const memo = deals.get(dealId);
      // Outside search, callers can show paths for old records. Keep only live document paths in the memo.
      return memo?.ids.has(record.docId) ? memo.path(record, shownRoom) : shownPath(record, shownRoom);
    };
  }
  const shorts = new Map<string, { paths: string[]; map: Map<string, string[]> }>();
  const shortMap = (dealId?: string) => dealId ? shorts.get(dealId)?.map : undefined;
  const words = (text: string, dealId?: string) => expandWords(text, shortMap(dealId));

  function shortNamesFor(dealId: string, records: () => DocRecord[], path: (record: DocRecord) => string): void {
    if (!control.search.builtInSynonyms) return;
    const paths = records().map(path);
    const cached = shorts.get(dealId);
    if (cached && sameParts(cached.paths, paths)) return;
    const entries = Object.entries({ ...shortNamesIn(paths), ...libraryShort });
    const map = new Map(entries.map(([key, value]) => [shortKey(key), searchTerms(value)]));
    shorts.set(dealId, { paths, map });
  }
  /** `snapshot` is the deal's full one (`fullSnapshot`) for search; a tree leaves it out and is compared by value. */
  function groupedFamilies(
    dealId: string, records: DocRecord[], links: LinkRead[], gone: DocRecord[] = [], snapshot?: Snapshot,
  ) {
    return get(dealId).drafts(snapshot, records, links, gone);
  }
  return { get, fullSnapshot, groupedFamilies, whereIn, shortNamesFor, shortMap, words };
}
