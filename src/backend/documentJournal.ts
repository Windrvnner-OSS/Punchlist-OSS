import { compareLines, journalOrder } from './journalOrder';
/** Shared document sightings, folder reads, and descriptions, replayed in the same order on each PC. */
import path from 'node:path';
import {
  familyKey, parseFamilyLine, type FamilyObservation, type FamilyOutcome, type SharedFamilyScore,
} from './familyJournal';
import { parseWordLine, wordFilesOf, type WordLine, type WordObservation } from './wordJournal';
import { candidatePairKey } from './meaningSearch';
import type { DocLine, DocPlace, DocRecord, DocumentsOptions } from './documents';
import type { Folder } from './logRepository';
import { appendOwn, dealFiles, forgetCompared, healOwn } from './ownFile';
import { readLines, type ReplayLine } from './documentJournalLines';
import { copyPlace, takeDescription, takeSend, takeTimes } from './placeTimes';
import { ULID } from '../domain/model';
import { sha256 } from '../domain/sha256';
import { expected } from '../domain/errors';
import { noted } from '../ports/errorNotes';
import { punchlistJournal } from './punchlistFolderFault';
import { sameJournalIdentity, sameJournalMetadata, type JournalCursor } from './journalFolder';

interface SightedPlace extends DocPlace {
  by: Set<string>;
  first: string;
}

interface DocumentSight {
  places: Map<string, SightedPlace>;
  left: boolean;
  firstSeen: Map<string, string>;
}

type Sight = Map<string, DocumentSight>;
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
  lastFamilyOrder: number;
  words: Map<string, WordLine>;
  familyOutcomes: Map<string, Map<string, FamilyOutcome>>;
  familyScores: Map<string, SharedFamilyScore>;
  familyScoreModels: Map<string, Map<string, number>>;
  rejectedLines: number;
  /** counts lines applied to this object, so what is derived from it can tell it changed in place (#2266) */
  applied: number;
}

type Observation = Omit<DocLine, 'v' | 'pc' | 'at' | 'order'>;
type JournalOptions = Pick<DocumentsOptions, 'shared' | 'local' | 'installId'> & {
  clock: () => string;
  isPurgedDeal?: (dealId: string) => boolean;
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
  const sight: DocumentSight = journal.sight.get(line.docId)
    ?? { places: new Map(), left: false, firstSeen: new Map() };
  journal.sight.set(line.docId, sight);
  const observed = line.rel !== undefined && line.folder !== undefined
    ? notePlace(sight.places, line, line.folder, line.rel)
    : undefined;
  // Keep the first sighting in replay order even if a later PC observation has an earlier clock time.
  if (observed && !sight.firstSeen.has(line.pc)) sight.firstSeen.set(line.pc, line.at);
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

function replay(
  shared: Pick<Folder, 'read'>, files: string[], dealId: string, ownNames: string[], rejected: Set<string>,
) {
  const { lines, own, rejected: current, unreadable } = readLines(shared, files, dealId, ownNames, rejected);
  const journal: Journal = {
    docs: new Map(), sight: new Map(), reads: new Map(), shuts: new Map(), lastOrder: -Infinity,
    rejectedLines: current.size, lastFamilyOrder: -Infinity, applied: 0,
    familyOutcomes: new Map(), familyScores: new Map(), familyScoreModels: new Map(), words: new Map(),
  };
  for (const entry of lines) applyReplayLine(journal, entry);
  return { journal, rejected: current, own, unreadable };
}

/** A replay that skipped an unreadable file is read again at the next look, never served from its marks (#2466). */
function marksToKeep(replayed: { unreadable: string[] }, marks: Map<string, Mark>): Map<string, Mark> {
  return replayed.unreadable.length ? new Map() : marks;
}

function applyReplayLine(journal: Journal, entry: ReplayLine) {
  journal.applied++;
  if (entry.kind === 'docs') {
    applyObservation(journal, entry.line);
    journal.lastOrder = journalOrder(entry.line);
    return;
  }
  if (entry.kind === 'words') {
    journal.words.set(entry.line.docId, entry.line);
    return;
  }
  const { line } = entry;
  journal.lastFamilyOrder = journalOrder(line);
  if (line.kind === 'family') {
    const key = familyKey(line.input);
    const outcomes = journal.familyOutcomes.get(key) ?? new Map<string, FamilyOutcome>();
    outcomes.delete(line.fingerprint);
    outcomes.set(line.fingerprint, line);
    journal.familyOutcomes.set(key, outcomes);
  } else {
    const model = journal.familyScoreModels.get(line.model) ?? new Map<string, number>();
    for (const [left, right, score] of line.scores) {
      const key = candidatePairKey([left, right]);
      model.set(key, score);
      journal.familyScores.set(key, { model: line.model, score });
    }
    journal.familyScoreModels.set(line.model, model);
  }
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

type Mark = JournalCursor | string | null;
type JournalCache = ReturnType<typeof replay> & { marks?: Map<string, Mark> };
type AppendReceipt = { before: JournalCursor; after: JournalCursor };

function sameMark(left: Mark | undefined, right: Mark): boolean {
  if (!left || !right || typeof left === 'string' || typeof right === 'string') return left === right;
  return sameJournalIdentity(left, right) && sameJournalMetadata(left, right);
}

function matchesReplay(before: JournalCursor, mark: Mark | undefined): boolean {
  return mark === undefined ? before.size === 0 : sameMark(mark, before);
}

/** A receipt advances the append cursor, not the replay watermark returned to readers. */
function cacheAppend(
  mark: (name: string) => Mark, cached: JournalCache, name: string, text: string, entry: ReplayLine,
  receipt?: AppendReceipt,
): boolean {
  const marks = cached.marks;
  cached.marks = undefined;
  const file = cached.own.get(name);
  file?.pending.push(entry);
  if (!marks || !file?.complete || !receipt || !matchesReplay(receipt.before, marks.get(name))) return false;
  try {
    // The sync client can replace the path while the descriptor still names the earlier file.
    if (!sameMark(mark(name), receipt.after)) return false;
    file.hash.update(text);
    marks.set(name, receipt.after);
    cached.marks = marks;
    return true;
  } catch (error) {
    // The append already committed. Leave the cache invalidated so the next read retries.
    noted(error, `checking the appended document observation in ${name}`);
    return false;
  }
}

function marksOf(folder: Pick<Folder, 'size' | 'modifiedAt' | 'journalCursor'>, files: string[]) {
  return new Map(files.map((name) => [name, markOf(folder, name)]));
}

function markOf(folder: Pick<Folder, 'size' | 'modifiedAt' | 'journalCursor'>, name: string): Mark {
  return folder.journalCursor ? folder.journalCursor(name) : journalFileMark(folder, name);
}

function matchesMarks(previous: Map<string, Mark> | undefined, current: Map<string, Mark>): boolean {
  return previous?.size === current.size && [...current].every(([name, mark]) => sameMark(previous.get(name), mark));
}

/** An in-place rewrite can leave the append receipt unchanged. Only a full digest can confirm the prefix. */
function pendingFiles(cached: JournalCache) {
  return [...cached.own].filter(([, file]) => file.pending.length);
}

function confirmPending(shared: Pick<Folder, 'read'>, cached: JournalCache): boolean {
  const pending = pendingFiles(cached);
  for (const [name, file] of pending) {
    const text = shared.read(name);
    if (text === null || sha256(text) !== file.hash.copy().digest('hex')) return false;
  }
  for (const [, file] of pending) {
    for (const entry of file.pending) applyReplayLine(cached.journal, entry);
    file.pending.length = 0;
  }
  return true;
}

/** The newest line for each document across the peers' journals and this PC's own. */
function latestWords(
  peer: ReadonlyMap<string, WordLine> | undefined, mine: ReadonlyMap<string, WordLine>,
): Map<string, WordLine> {
  const words = new Map(peer);
  for (const line of mine.values()) {
    const prior = words.get(line.docId);
    if (!prior || compareLines(prior, line) < 0) words.set(line.docId, line);
  }
  return words;
}

/** Keep the word stream's cursor separate from sightings, which can be read and appended for every document. */
function wordStream(
  shared: Pick<Folder, 'append' | 'list' | 'read' | 'size' | 'modifiedAt' | 'journalCursor'>,
  { local, installId, clock, isPurgedDeal }: Omit<JournalOptions, 'shared'>,
) {
  const sharedWords = new Map<string, JournalCache>();
  const localWords = new Map<string, JournalCache>();
  const views = new Map<string, Map<string, WordLine>>();
  const orders = new Map<string, number>();
  const own = (dealId: string) => `words-${installId}-${dealId}-1.jsonl`;

  function readWords(dealId: string): ReadonlyMap<string, WordLine> {
    if (isPurgedDeal?.(dealId)) return new Map();
    const name = own(dealId);
    const before = sharedWords.get(dealId);
    const beforeLocal = localWords.get(dealId);
    healOwn(shared, local, name);
    let peer = before;
    try {
      peer = replayWords(shared, wordFilesOf(shared.list(), dealId), dealId, before);
      sharedWords.set(dealId, peer);
    } catch (error) {
      noted(error, `reading the shared word journal for ${dealId}`);
    }
    const mine = replayWords(local, [name], dealId, beforeLocal);
    localWords.set(dealId, mine);
    const view = views.get(dealId);
    if (view && before === peer && beforeLocal === mine) return view;
    const words = latestWords(peer?.journal.words, mine.journal.words);
    let order = orders.get(dealId) ?? -Infinity;
    for (const line of words.values()) order = Math.max(order, journalOrder(line));
    orders.set(dealId, order);
    views.set(dealId, words);
    return words;
  }

  function appendWords(dealId: string, observation: WordObservation): WordLine | undefined {
    if (isPurgedDeal?.(dealId)) return;
    if (!views.has(dealId)) readWords(dealId);
    const line = parseWordLine({ ...observation, ...nextHeader(installId, clock(), orders.get(dealId) ?? -Infinity) });
    const name = own(dealId);
    const failure = appendOwn(shared, local, name, JSON.stringify(line) + '\n', 'local-first');
    if (failure !== undefined) noted(failure, `sharing word counts in ${name}`);
    orders.set(dealId, journalOrder(line));
    return line;
  }

  return { readWords, appendWords };
}

function replayWords(
  folder: Pick<Folder, 'size' | 'read' | 'modifiedAt' | 'journalCursor'>, files: string[],
  dealId: string, previous: JournalCache | undefined,
): JournalCache {
  const marks = marksOf(folder, files);
  if (previous && matchesMarks(previous.marks, marks)) return previous;
  const replayed = replay(folder, files, dealId, [], previous?.rejected ?? new Set());
  return { ...replayed, marks: marksToKeep(replayed, marks) };
}

function nextHeader(pc: string, at: string, replayed: number) {
  const time = Date.parse(at);
  // The journal's replay order survives a clock correction. Keep the observed time for expiry.
  const order = Math.max(time, replayed + 1);
  return { v: 1 as const, pc, at, ...(order > time ? { order } : {}) };
}

function lastOrder(cached: JournalCache, name: string, replayed: number): number {
  const pending = cached.own.get(name)?.pending.at(-1);
  return pending ? journalOrder(pending.line) : replayed;
}

export function documentJournal({ shared: folder, local, installId, clock, isPurgedDeal }: JournalOptions) {
  const shared = punchlistJournal(folder);
  const cache = new Map<string, JournalCache>();
  const mine = (dealId: string) => `docs-${installId}-${dealId}.jsonl`;
  const familyFile = (dealId: string) => `families-${installId}-${dealId}.jsonl`;
  function filesOf(dealId: string) {
    const names = shared.list();
    return [...dealFiles(names, 'docs', dealId), ...dealFiles(names, 'families', dealId)];
  }
  const mark = (name: string) => markOf(shared, name);

  function snapshot(dealId: string) {
    const files = filesOf(dealId);
    return { files, marks: marksOf(shared, files) };
  }

  function load(dealId: string, forAppend: boolean): JournalCache {
    const ownName = mine(dealId);
    const previous = cache.get(dealId);
    healOwn(shared, local, ownName);
    const familyName = familyFile(dealId);
    if (!forAppend && (shared.size(familyName) >= 0 || (local && local.size(familyName) >= 0))) {
      healOwn(shared, local, familyName);
    }
    let source = snapshot(dealId);
    if (previous && matchesMarks(previous.marks, source.marks)
      && (forAppend || confirmPending(shared, previous))) return previous;
    const pending = previous ? pendingFiles(previous) : [];
    if (pending.length) {
      for (const [name] of pending) healOwn(shared, local, name, { whole: true });
      source = snapshot(dealId);
    }
    const next = replay(shared, source.files, dealId, [ownName, familyName], previous?.rejected ?? new Set());
    const cached = { ...next, marks: marksToKeep(next, source.marks) };
    cache.set(dealId, cached);
    return cached;
  }

  function appendLine(cached: JournalCache, name: string, entry: ReplayLine) {
    const text = JSON.stringify(entry.line) + '\n';
    let receipt: AppendReceipt | undefined;
    const observe = shared.journalCursor ? (before: JournalCursor, after: JournalCursor) => {
      receipt = { before, after };
    } : undefined;
    appendOwn(shared, local, name, text, 'shared-first', observe);
    if (!cacheAppend(mark, cached, name, text, entry, receipt)) {
      // The append can leave copies of equal length that no longer contain the same observations.
      forgetCompared(shared, name);
    }
  }

  function append(dealId: string, observation: Observation) {
    const cached = load(dealId, true);
    const name = mine(dealId);
    const order = lastOrder(cached, name, cached.journal.lastOrder);
    const line = { ...observation, ...nextHeader(installId, clock(), order) };
    appendLine(cached, name, { kind: 'docs', line });
  }

  function appendFamily(dealId: string, observation: FamilyObservation) {
    const cached = load(dealId, true);
    const name = familyFile(dealId);
    const order = lastOrder(cached, name, cached.journal.lastFamilyOrder);
    const line = parseFamilyLine({ ...observation, ...nextHeader(installId, clock(), order) });
    appendLine(cached, name, { kind: 'families', line });
  }

  const read = (dealId: string) => load(dealId, false).journal;
  return {
    read, append, appendFamily, ...wordStream(shared, { local, installId, clock, isPurgedDeal }),
    goneFromEveryScope: (ids: readonly string[]) => goneFromEveryScope(shared, read, ids),
  };
}
