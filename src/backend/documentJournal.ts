import { compareLines, journalOrder } from './journalOrder';
/** Shared document sightings, folder reads, and descriptions, replayed in the same order on each PC. */
import path from 'node:path';
import type { DocLine, DocPlace, DocRecord, DocumentsOptions } from './documents';
import type { Folder } from './logRepository';
import { appendOwn, dealFilePattern, dealFiles, forgetCompared, healOwn, terminatedLines } from './ownFile';
import { copyPlace, takeDescription, takeSend, takeTimes } from './placeTimes';
import { ULID } from '../domain/model';
import { sha256 } from '../domain/sha256';
import { expected } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { punchlistJournal } from './punchlistFolderFault';

interface SightedPlace extends DocPlace {
  by: Set<string>;
  first: string;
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

export interface Journal {
  docs: Map<string, DocRecord>;
  sight: Sight;
  reads: Reads;
  shuts: Shuts;
  lastOrder: number;
  rejectedLines: number;
}

type Observation = Omit<DocLine, 'v' | 'pc' | 'at' | 'order'>;
type JournalOptions = Pick<DocumentsOptions, 'shared' | 'local' | 'installId'> & {
  clock: () => string;
};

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

function noteRead(reads: Reads, line: DocLine) {
  const folder = line.read ?? line.folder ?? line.left?.folder;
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
  takeTimes(place, line);
  places.set(key, place);
  return place;
}

function noteAbsence(sight: { places: Map<string, SightedPlace>; left: boolean }, line: DocLine) {
  if (!line.left) return;
  // Replay is already ordered: this departure supersedes every earlier sighting at this place.
  sight.places.get(placeKey(line.left.folder, line.left.rel))?.by.clear();
  sight.left = true;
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
    if (line.readError === null) delete record.readError;
    else if (line.readError !== undefined) record.readError = line.readError;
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

function readLines(
  shared: Pick<Folder, 'read'>, names: string[], dealId: string, ownName: string, alreadyNoted: Set<string>,
) {
  const lines: DocLine[] = [];
  const rejected = new Set<string>();
  const valid = new Set<string>();
  const invalid = new Map<string, { error: unknown }>();
  const pattern = dealFilePattern('docs', dealId);
  let ownText = '';
  for (const name of names) {
    const source = pattern.exec(name)?.[1] ?? name;
    const occurrences = new Map<string, number>();
    let offset = 0;
    const text = shared.read(name) ?? '';
    if (name === ownName) ownText = text;
    for (const raw of terminatedLines(text)) {
      const start = offset;
      offset += Buffer.byteLength(raw) + 1;
      if (!raw || valid.has(raw)) continue;
      const rejectedLine = invalid.get(raw);
      if (rejectedLine) {
        noteRejectedLine({ raw, name, source, offset: start }, rejectedLine.error, occurrences, rejected, alreadyNoted);
        continue;
      }
      try {
        lines.push(readLine(raw));
        valid.add(raw);
      } catch (error) {
        invalid.set(raw, { error });
        noteRejectedLine({ raw, name, source, offset: start }, error, occurrences, rejected, alreadyNoted);
      }
    }
  }
  return { lines: lines.sort(compareLines), rejected, ownText };
}

class InvalidObservation extends Error {}

function readLine(raw: string): DocLine {
  const line = JSON.parse(raw) as DocLine;
  if (line?.v !== 1) {
    const version = line?.v;
    const described = typeof version === 'object' && version !== null ? 'non-scalar value' : String(version);
    throw new InvalidObservation(`Unsupported document journal version: ${described}`);
  }
  if (typeof line.docId !== 'string') throw new InvalidObservation('The document observation has no text docId');
  if (typeof line.at !== 'string') throw new InvalidObservation('The document observation has no text at field');
  return line;
}

/** The nth occurrence of identical corrupt bytes in a sync copy is the same rejection, not an extra one. */
function noteRejectedLine(
  { raw, name, source, offset }: { raw: string; name: string; source: string; offset: number },
  error: unknown, occurrences: Map<string, number>, rejected: Set<string>, alreadyNoted: Set<string>,
): void {
  const occurrence = (occurrences.get(raw) ?? 0) + 1;
  occurrences.set(raw, occurrence);
  const key = `${source}:${sha256(Buffer.from(raw))}:${occurrence}`;
  if (rejected.has(key) || alreadyNoted.has(key)) {
    expected(error, SyntaxError, InvalidObservation);
  } else {
    noted(error, `reading a document observation in ${name} at offset ${offset}`);
  }
  rejected.add(key);
}

function replay(
  shared: Pick<Folder, 'read'>, files: string[], dealId: string, ownName: string, rejected: Set<string>,
) {
  const { lines, ownText, rejected: current } = readLines(shared, files, dealId, ownName, rejected);
  const journal: Journal = {
    docs: new Map(), sight: new Map(), reads: new Map(), shuts: new Map(), lastOrder: -Infinity,
    rejectedLines: current.size,
  };
  for (const line of lines) applyObservation(journal, line);
  const last = lines.at(-1);
  if (last) journal.lastOrder = journalOrder(last);
  return { journal, rejected: current, ownText };
}

const JOURNAL_SCOPE = new RegExp(`^docs-.+-(d_${ULID}|me_[a-f0-9]{16})(?:[- ][^/]*)?\\.jsonl$`);

function knownDocumentScopes(shared: Pick<Folder, 'list' | 'size'>): Set<string> | undefined {
  const scopes = new Set<string>();
  for (const file of shared.list()) {
    if (!file.startsWith('docs-') || !file.endsWith('.jsonl')) continue;
    const scope = JOURNAL_SCOPE.exec(file)?.[1];
    // An unknown or unreadable scope is not proof that it lost the document.
    if (!scope || shared.size(file) < 0) return undefined;
    scopes.add(scope);
  }
  return scopes;
}

function gatherScopeDepartures(journal: Journal, ids: readonly string[], gone: Set<string>, standing: Set<string>) {
  for (const id of ids) {
    if (journal.docs.has(id)) (isGone(journal.sight, id) ? gone : standing).add(id);
  }
}

/** Store ids are content ids and can be shared by multiple deals or Home attachments. */
function goneFromEveryScope(
  shared: Pick<Folder, 'list' | 'size'>, read: (dealId: string) => Journal, ids: readonly string[],
): Set<string> {
  const scopes = knownDocumentScopes(shared);
  if (!scopes) return new Set();
  const gone = new Set<string>();
  const standing = new Set<string>();
  for (const scope of scopes) {
    gatherScopeDepartures(read(scope), ids, gone, standing);
  }
  for (const id of standing) gone.delete(id);
  return gone;
}


/** Sync can replace a file without changing its length. Reuse the folder's journal time signal (#2071). */
function journalFileMark(shared: Pick<Folder, 'size' | 'modifiedAt'>, name: string): string {
  const size = shared.size(name);
  try {
    const time = size < 0 ? undefined : shared.modifiedAt?.(name);
    return `${size}:${time}`;
  } catch (error) {
    expected(error, 'ENOENT');
    return 'missing';
  }
}

type JournalCache = ReturnType<typeof replay> & { marks?: Map<string, string> };

/** Advance the mark only when the shared file contains exactly the replayed prefix and our complete new line. */
function cacheAppend(
  shared: Pick<Folder, 'read' | 'size' | 'modifiedAt'>, cached: JournalCache, name: string, text: string, line: DocLine,
): boolean {
  const marks = cached.marks;
  cached.marks = undefined;
  if (!marks || (cached.ownText && !cached.ownText.endsWith('\n'))) return false;
  try {
    // Sampling first keeps a change after verification eligible for replay on the next read.
    const mark = journalFileMark(shared, name);
    const written = shared.read(name);
    if (written?.length !== cached.ownText.length + text.length
      || !written.startsWith(cached.ownText) || !written.endsWith(text)) return false;
    applyObservation(cached.journal, line);
    cached.journal.lastOrder = journalOrder(line);
    cached.ownText = written;
    marks.set(name, mark);
    cached.marks = marks;
    return true;
  } catch (error) {
    // The append already committed. Leave the cache invalidated so the next read retries.
    noted(error, `checking the appended document observation in ${name}`);
    return false;
  }
}

export function documentJournal({ shared: folder, local, installId, clock }: JournalOptions) {
  const shared = punchlistJournal(folder);
  const cache = new Map<string, JournalCache>();
  const mine = (dealId: string) => `docs-${installId}-${dealId}.jsonl`;
  const filesOf = (dealId: string) => dealFiles(shared.list(), 'docs', dealId);
  const mark = (name: string) => journalFileMark(shared, name);

  function read(dealId: string): Journal {
    const ownName = mine(dealId);
    healOwn(shared, local, ownName);
    const files = filesOf(dealId);
    const marks = new Map(files.map((name) => [name, mark(name)]));
    const previous = cache.get(dealId);
    if (previous?.marks?.size === marks.size
      && [...marks].every(([name, hint]) => previous.marks?.get(name) === hint)) return previous.journal;
    const next = replay(shared, files, dealId, ownName, previous?.rejected ?? new Set());
    cache.set(dealId, { ...next, marks });
    return next.journal;
  }

  function append(dealId: string, observation: Observation) {
    const journal = read(dealId);
    const at = clock();
    const time = Date.parse(at);
    // A new observation follows those already read, even after a clock correction. Keep the real time for expiry.
    const order = Math.max(time, journal.lastOrder + 1);
    const line: DocLine = { ...observation, v: 1, pc: installId, at, ...(order > time ? { order } : {}) };
    const name = mine(dealId);
    const text = JSON.stringify(line) + '\n';
    appendOwn(shared, local, name, text);
    const previous = cache.get(dealId);
    if (!previous || !cacheAppend(shared, previous, name, text, line)) {
      // The append can leave copies of equal length that no longer contain the same observations.
      forgetCompared(shared, name);
    }
  }

  return { read, append, goneFromEveryScope: (ids: readonly string[]) => goneFromEveryScope(shared, read, ids) };
}
