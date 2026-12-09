/** Shared document sightings, folder reads, and descriptions, replayed in the same order on each PC. */
import path from 'node:path';
import type { DocLine, DocPlace, DocRecord, DocumentsOptions } from './documents';
import type { Folder } from './logRepository';
import { appendOwn, dealFiles, healOwn, wholeLines } from './ownFile';
import { copyPlace, takeDescription, takeSend, takeTimes } from './placeTimes';
import { expected } from '../domain/errors';
import { punchlistJournal } from './punchlistFolderFault';

interface SightedPlace extends DocPlace {
  by: Set<string>;
  first: string;
  /** When a PC first found no file here, since it was last seen here. */
  missed?: string;
}

type Sight = Map<string, { places: Map<string, SightedPlace>; left: boolean }>;
/** For each folder and PC, when that PC last said anything about the folder. */
type Reads = Map<string, Map<string, string>>;
interface FolderRead {
  at: string;
  shut: string[];
  opened: string[];
}
/** For each folder and PC, the access recorded on its last completed read. */
type Shuts = Map<string, Map<string, FolderRead>>;

interface Journal {
  sizes: string;
  docs: Map<string, DocRecord>;
  sight: Sight;
  reads: Reads;
  shuts: Shuts;
  lastOrder: number;
}

type Observation = Omit<DocLine, 'v' | 'pc' | 'at' | 'order'>;
type JournalOptions = Pick<DocumentsOptions, 'shared' | 'local' | 'installId'> & { clock: () => string };

export const placeKey = (folder: string, rel: string) => `${folder}\u0000${rel}`;

/** No PC sees the file anymore. */
export function isGone(sight: Sight, docId: string): boolean {
  const seen = sight.get(docId);
  return !!seen?.left && [...seen.places.values()].every((place) => !place.by.size);
}

/** The content counts carried by a document journal entry. */
export function contentCounts(record: Pick<DocRecord, 'tracked' | 'comments' | 'notes'>) {
  return {
    ...(record.tracked !== undefined ? { tracked: record.tracked } : {}),
    ...(record.comments ? { comments: record.comments } : {}),
    ...(record.notes ? { notes: record.notes } : {}),
  };
}

function journalOrder(line: DocLine): number {
  const order = line.order ?? Date.parse(line.at);
  // Keep undated observations in replay without letting them invalidate the journal watermark (#1933).
  return Number.isFinite(order) ? order : -Infinity;
}

function compareLines(first: DocLine, second: DocLine): number {
  const firstOrder = journalOrder(first);
  const secondOrder = journalOrder(second);
  if (firstOrder !== secondOrder) return firstOrder < secondOrder ? -1 : 1;
  return first.pc < second.pc ? -1 : first.pc > second.pc ? 1 : 0;
}

function noteRead(reads: Reads, line: DocLine) {
  const folder = line.read ?? line.folder ?? line.left?.folder ?? line.missed?.folder ?? line.cleared?.folder;
  if (folder === undefined) return;
  const by = reads.get(folder) ?? new Map<string, string>();
  reads.set(folder, by);
  if ((by.get(line.pc) ?? '') < line.at) by.set(line.pc, line.at);
}

function noteShut(shuts: Shuts, line: DocLine) {
  if (line.read === undefined) return;
  const by = shuts.get(line.read) ?? new Map<string, FolderRead>();
  shuts.set(line.read, by);
  by.set(line.pc, { at: line.at, shut: line.shut ?? [], opened: line.opened ?? [] });
}

function notePlace(places: Map<string, SightedPlace>, line: DocLine, folder: string, rel: string) {
  const key = placeKey(folder, rel);
  const place: SightedPlace = places.get(key) ?? {
    folder, rel, name: line.name ?? path.basename(rel), by: new Set<string>(), first: line.at,
  };
  if (line.name) place.name = line.name;
  place.by.add(line.pc);
  delete place.missed;
  takeTimes(place, line);
  places.set(key, place);
  return place;
}

function noteAbsence(sight: { places: Map<string, SightedPlace>; left: boolean }, line: DocLine) {
  if (line.left) {
    sight.places.get(placeKey(line.left.folder, line.left.rel))?.by.delete(line.pc);
    sight.left = true;
  }
  if (line.cleared) {
    const place = sight.places.get(placeKey(line.cleared.folder, line.cleared.rel));
    if (place) {
      for (const pc of line.cleared.by ?? []) place.by.delete(pc);
      delete place.missed;
    }
    sight.left = true;
  }
  if (line.missed) {
    const place = sight.places.get(placeKey(line.missed.folder, line.missed.rel));
    if (place && !place.missed) place.missed = line.at;
  }
}

function comparePlaces(first: SightedPlace, second: SightedPlace): number {
  if (first.first !== second.first) return first.first < second.first ? -1 : 1;
  return placeKey(first.folder, first.rel) < placeKey(second.folder, second.rel) ? -1 : 1;
}

function takeSightings(record: DocRecord, places: Map<string, SightedPlace>, observed: SightedPlace | undefined) {
  // Keep the first place still seen and list other sightings as copies. With none, keep the last observed place.
  const seen = [...places.values()].filter((place) => place.by.size).sort(comparePlaces);
  const main = seen[0] ?? observed;
  if (main) {
    Object.assign(record, copyPlace(main));
    if (!main.times) delete record.times;
  }
  const copies = seen.slice(1).map(copyPlace);
  if (copies.length) record.copies = copies;
  else delete record.copies;
}

function takeContent(record: DocRecord, line: DocLine, observed: SightedPlace | undefined) {
  if (observed) {
    Object.assign(record, {
      hash: line.hash ?? record.hash,
      size: line.size ?? record.size,
      ...(line.pages !== undefined ? { pages: line.pages } : {}),
      ...(line.via !== undefined ? { via: line.via } : {}),
      ...contentCounts(line),
      ...(line.words !== undefined ? { words: line.words } : {}),
      ...(line.properties !== undefined ? { properties: line.properties } : {}),
    });
  } else if (line.pages !== undefined) {
    // The first conversion after a direct-text read records pages without recording a place.
    Object.assign(record, {
      pages: line.pages, ...(line.via !== undefined ? { via: line.via } : {}), ...contentCounts(line),
    });
  }
}

function applyObservation(journal: Journal, line: DocLine) {
  noteRead(journal.reads, line);
  noteShut(journal.shuts, line);
  if (line.read !== undefined) return;

  const record: DocRecord = journal.docs.get(line.docId) ?? {
    docId: line.docId, hash: '', name: '', folder: '', rel: '', size: 0,
  };
  const sight = journal.sight.get(line.docId) ?? { places: new Map<string, SightedPlace>(), left: false };
  journal.sight.set(line.docId, sight);
  const observed = line.rel !== undefined && line.folder !== undefined
    ? notePlace(sight.places, line, line.folder, line.rel)
    : undefined;
  noteAbsence(sight, line);
  takeContent(record, line, observed);
  takeSightings(record, sight.places, observed);
  takeDescription(record, line);
  takeSend(record, line);
  if (line.tried !== undefined && record.summary === undefined && line.tried >= (record.undescribed?.tries ?? 0)) {
    record.undescribed = { tries: line.tried, at: line.at };
  }
  journal.docs.set(line.docId, record);
}

function readLines(shared: Pick<Folder, 'read'>, names: string[]): DocLine[] {
  const lines: DocLine[] = [];
  // A line in a file and in its sync conflict copy counts once.
  const seen = new Set<string>();
  for (const name of names) {
    for (const raw of wholeLines(shared.read(name) ?? '', 0, seen)) {
      try {
        const line = JSON.parse(raw) as DocLine;
        if (line?.v === 1 && typeof line.docId === 'string' && typeof line.at === 'string') lines.push(line);
      } catch (error) { expected(error, SyntaxError); /* a damaged line is left out */ }
    }
  }
  return lines.sort(compareLines);
}

function replay(shared: Pick<Folder, 'read'>, files: string[], sizes: string): Journal {
  const journal: Journal = {
    sizes, docs: new Map(), sight: new Map(), reads: new Map(), shuts: new Map(), lastOrder: -Infinity,
  };
  const lines = readLines(shared, files);
  for (const line of lines) applyObservation(journal, line);
  const last = lines.at(-1);
  if (last) journal.lastOrder = journalOrder(last);
  return journal;
}

export function documentJournal({ shared: folder, local, installId, clock }: JournalOptions) {
  const shared = punchlistJournal(folder);
  const cache = new Map<string, Journal>();
  const mine = (dealId: string) => `docs-${installId}-${dealId}.jsonl`;
  const filesOf = (dealId: string) => dealFiles(shared.list(), 'docs', dealId);
  const sizesOf = (names: string[]) => names.map((name) => `${name}:${shared.size(name)}`).join('|');

  function read(dealId: string): Journal {
    healOwn(shared, local, mine(dealId));
    const files = filesOf(dealId);
    const sizes = sizesOf(files);
    const cached = cache.get(dealId);
    if (cached?.sizes === sizes) return cached;
    const journal = replay(shared, files, sizes);
    cache.set(dealId, journal);
    return journal;
  }

  function append(dealId: string, observation: Observation) {
    const journal = read(dealId);
    const at = clock();
    const time = Date.parse(at);
    // A new observation follows those already read, even after a clock correction. Keep the real time for expiry.
    const order = Math.max(time, journal.lastOrder + 1);
    const line: DocLine = { ...observation, v: 1, pc: installId, at, ...(order > time ? { order } : {}) };
    appendOwn(shared, local, mine(dealId), JSON.stringify(line) + '\n');
    applyObservation(journal, line);
    cache.set(dealId, { ...journal, lastOrder: order, sizes: sizesOf(filesOf(dealId)) });
  }

  return { read, append };
}
