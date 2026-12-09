import { control } from '../control';
import { fold, searchTerms, tokens } from '../domain/words';
import type { DocRecord } from './documents';
import type { LinkRead } from './familyLinks';
import { families } from './families';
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

type KindLink = { id: string; rev: number; inConflict: boolean };
type DraftLink = KindLink & Pick<LinkRead['link'], 'docId' | 'mode' | 'family' | 'current'>;

export function kindLinks(reads: LinkRead[]): KindLink[] {
  return reads.map(({ link, inConflict }) => ({ id: link.id, rev: link.rev, inConflict }));
}

function sameKindLink(saved: KindLink, { link, inConflict }: LinkRead): boolean {
  return saved.id === link.id && saved.rev === link.rev && saved.inConflict === inConflict;
}

export function sameKindLinks(saved: KindLink[], links: LinkRead[]): boolean {
  return saved.length === links.length && saved.every((entry, index) => sameKindLink(entry, links[index]));
}

function sameDraftLinks(saved: DraftLink[], links: LinkRead[]): boolean {
  return saved.length === links.length && saved.every((entry, index) => {
    const read = links[index];
    const { docId, mode, family, current } = read.link;
    return sameKindLink(entry, read) && entry.docId === docId && entry.mode === mode
      && entry.family === family && entry.current === current;
  });
}

function draftsMemo() {
  let saved: { snapshot: Snapshot; links: DraftLink[]; value: ReturnType<typeof families> } | undefined;
  return (snapshot: Snapshot, records: DocRecord[], links: LinkRead[]) => {
    if (saved?.snapshot === snapshot && sameDraftLinks(saved.links, links)) return saved.value;
    const value = families(records.map((record) => ({ docId: record.docId, path: roomPath(record) })), links);
    const inputs = links.map(({ link, inConflict }) => ({ ...link, inConflict }));
    saved = { snapshot, links: inputs, value };
    return value;
  };
}

export function rememberDeal<Value>(deals: Map<string, Value>, dealId: string, value: Value): Value {
  deals.set(dealId, value);
  if (deals.size > 50) {
    for (const id of [...deals.keys()].slice(0, -25)) deals.delete(id);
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
  return { get, fullSnapshot, whereIn, shortNamesFor, shortMap, words };
}
