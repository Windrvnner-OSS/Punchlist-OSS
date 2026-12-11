/** Shared document sightings, folder reads, and descriptions, replayed in the same order on each PC. */
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import type { DocLine, DocPlace, DocRecord, DocumentsOptions } from './documents';
import type { ConversationFolders } from './conversationDelivery';
import { attachmentPayload, type AttachmentJob, JournalAttachments, journalObservation } from './journalAttachment';
import { SharedFirstStream } from './sharedFirstStream';
import { parsePublishedName, readSealedSave, type SealedSave } from './sealedSave';
import { copyPlace, takeDescription, takeSend, takeTimes } from './placeTimes';
import type { CheckDelivery } from '../ports';
import {
  deliveryOf, folderSave, projectionFailure, refusedSave, saveDelivery, SaveNotConfirmed,
} from './streamDelivery';
import type { EffectEvidence } from './streamDelivery';
import { errorText } from '../domain/result';
import { noted } from '../ports/errorNotes';
import { PunchlistFolderFault } from './punchlistFolderFault';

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
}

type Observation = Omit<DocLine, 'v' | 'pc' | 'at' | 'order'>;
type JournalOptions = Pick<DocumentsOptions, 'shared' | 'local' | 'installId' | 'journalBinding'>
  & { clock: () => string };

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

function knownDocumentScopes(shared: ConversationFolders['shared']): Set<string> | undefined {
  const scopes = new Set<string>();
  for (const name of shared.list()) {
    const parsed = parsePublishedName(name);
    if (parsed?.kind !== 'journal') continue;
    try {
      const bytes = shared.readPublishedBytes(name);
      if (!bytes) return undefined;
      const save = readSealedSave(bytes);
      // An unknown or unreadable scope is not proof that it lost the document.
      if (save.kind !== 'journal' || save.sealedDigest !== parsed.digest) return undefined;
      scopes.add(save.scope);
    } catch (error) {
      noted(error, `Reading document scope ${name}`);
      return undefined;
    }
  }
  return scopes;
}

/** Store ids are content ids and can be shared by multiple deals or Home attachments. */
function goneFromEveryScope(
  shared: ConversationFolders['shared'], read: (scope: string) => Journal, ids: readonly string[],
) {
  const scopes = knownDocumentScopes(shared);
  if (!scopes) return new Set<string>();
  const gone = new Set<string>();
  const standing = new Set<string>();
  for (const scope of scopes) {
    const journal = read(scope);
    for (const id of ids) {
      if (journal.docs.has(id)) (isGone(journal.sight, id) ? gone : standing).add(id);
    }
  }
  for (const id of standing) gone.delete(id);
  return gone;
}

type Replay = { records: SealedSave[]; journal: Journal };

class DocumentJournal {
  private readonly retryProjection = new Set<string>();
  private readonly indexing = new AsyncLocalStorage<string>();
  private readonly streams = new Map<string, SharedFirstStream>();
  private readonly deliveries = new Map<string, CheckDelivery>();
  private readonly cache = new Map<string, Replay>();
  private readonly roomHints = new Map<string, { hint: string; journal: Journal }>();

  constructor(private readonly options: JournalOptions, private readonly attachments?: JournalAttachments) {}

  private project(
    journal: Journal, save: SealedSave, log: SharedFirstStream, live?: AttachmentJob,
  ): EffectEvidence | undefined {
    const { line, bytes } = journalObservation(save);
    let observation = line;
    let failure: EffectEvidence | undefined;
    if (bytes && this.attachments) {
      try {
        observation = this.attachments.project(save, log, line, bytes, live);
      } catch (error) {
        this.retryProjection.add(save.scope);
        failure = projectionFailure(save.saveId, error);
      }
    }
    applyObservation(journal, observation);
    return failure;
  }

  private projectRecord(journal: Journal, save: SealedSave, log: SharedFirstStream, live?: AttachmentJob) {
    try {
      return this.project(journal, save, log, live);
    } catch (error) {
      return projectionFailure(save.saveId, error);
    }
  }

  private showEffects(dealId: string, effects: EffectEvidence[]) {
    if (!effects.length) return;
    const { saves } = deliveryOf({ drafts: [], held: [], incomplete: false }, 'journal', effects);
    this.deliveries.set(dealId, { incomplete: true, saves: [...(this.deliveries.get(dealId)?.saves ?? []), ...saves] });
  }

  private stream(dealId: string) {
    const { shared, local, journalBinding } = this.options;
    let log = this.streams.get(dealId);
    if (!log) {
      log = new SharedFirstStream('journal', dealId, { shared, local, binding: journalBinding ?? '' },
        ({ sealed }) => this.attachments?.owns(sealed) ?? false);
      this.streams.set(dealId, log);
    }
    return log;
  }

  private acceptView(dealId: string, needFolder: boolean, view: ReturnType<SharedFirstStream['refresh']>) {
    const delivery = deliveryOf(view, 'journal');
    delivery.incomplete ||= view.readEvidence.length > 0;
    this.deliveries.set(dealId, delivery);
    for (const { name, error } of view.readEvidence) {
      if (!name && (needFolder || !view.records.length)) {
        throw new PunchlistFolderFault(errorText(error), { cause: error });
      }
      noted(error, `Reading document save ${name}`);
    }
  }

  read = (dealId: string, refresh = false): Journal => {
    const cached = this.cache.get(dealId);
    if (!refresh && cached && this.indexing.getStore() === dealId) return cached.journal;
    return this.replay(dealId, this.stream(dealId).refresh(), refresh);
  };

  private replay(dealId: string, view: ReturnType<SharedFirstStream['refresh']>, refresh = false): Journal {
    this.acceptView(dealId, refresh, view);
    const { records } = view;
    const cached = this.cache.get(dealId);
    this.roomHints.delete(dealId);
    const retry = this.retryProjection.delete(dealId) || this.attachments?.needsProjection(dealId);
    const prefix = !retry && cached?.records.every((save, index) => save.sealedDigest === records[index]?.sealedDigest)
      ? cached : undefined;
    if (prefix?.records.length === records.length) return prefix.journal;
    const journal = prefix ? { ...prefix.journal }
      : { docs: new Map(), sight: new Map(), reads: new Map(), shuts: new Map() };
    const log = this.stream(dealId);
    const effects = records.slice(prefix?.records.length ?? 0).flatMap((save) => {
      const failure = this.projectRecord(journal, save, log);
      return failure ? [failure] : [];
    });
    this.showEffects(dealId, effects);
    if (effects.length) this.cache.delete(dealId);
    else this.cache.set(dealId, { records, journal });
    return journal;
  }

  readScopes(dealIds: readonly string[]): ReadonlyMap<string, Journal> {
    const streams = new Map(dealIds.map((dealId) => [dealId, this.stream(dealId)]));
    const views = SharedFirstStream.refreshTogether('journal', streams);
    return new Map(Array.from(views, ([dealId, view]) => [dealId, this.replay(dealId, view)]));
  }

  // #1678: A stable directory can reuse the display name, never authorize a write or an effect.
  roomSnapshot = (dealId: string) => {
    const cached = this.roomHints.get(dealId);
    const hint = this.roomHint();
    if (hint && cached && cached.hint === hint) return cached.journal;
    const journal = this.read(dealId);
    if (hint && hint === this.roomHint() && !this.deliveries.get(dealId)?.incomplete) {
      this.roomHints.set(dealId, { hint, journal });
    }
    return journal;
  };

  private roomHint() {
    try {
      return this.options.shared.listingHint?.() ?? null;
    } catch (error) {
      noted(error, 'Checking for a changed document journal');
      return null;
    }
  }

  append = (dealId: string, observation: Observation, attachment?: Uint8Array, live?: AttachmentJob) => {
    const log = this.stream(dealId);
    this.reserveBeforeAppend(dealId, log);
    // The verified stream orders observations. Keep real time for expiry.
    const line: DocLine = { ...observation, v: 1, pc: this.options.installId, at: this.options.clock() };
    const payload = attachment ? attachmentPayload(line, attachment) : Buffer.from(JSON.stringify(line));
    const { status, save, error } = folderSave(() => log.save(payload));
    if (status !== 'committed') {
      this.deliveries.delete(dealId);
      if (status === 'pending') throw new SaveNotConfirmed(save.sealed.saveId, save.target, error);
      refusedSave('Document', save.target, error);
    }
    const cached = this.cache.get(dealId);
    if (cached) {
      cached.records.push(save.sealed);
      const failure = this.projectRecord(cached.journal, save.sealed, log, live);
      if (failure) {
        this.cache.delete(dealId);
        this.showEffects(dealId, [failure]);
      } else {
        cached.journal = { ...cached.journal };
      }
      this.roomHints.delete(dealId);
    }
    return save.sealed.saveId;
  };

  async appendConfirmed(dealId: string, observation: Observation, pause: () => Promise<void>, attachment?: Uint8Array) {
    try {
      this.append(dealId, observation, attachment);
    } catch (error) {
      if (!(error instanceof SaveNotConfirmed)) throw error;
      const log = this.stream(dealId);
      for (;;) {
        await pause();
        const { save, draft } = log.pollSave(error.saveId);
        if (draft?.status === 'refused') refusedSave('Document', draft.target, draft.cause);
        if (save) {
          this.rereadCommitted(dealId, save.saveId);
          return;
        }
      }
    }
  }

  private reserveBeforeAppend(dealId: string, log: SharedFirstStream) {
    if (!this.cache.has(dealId)) {
      this.read(dealId);
      return;
    }
    if (this.indexing.getStore() === dealId) return;
    // Warm writes reserve after newly published peer events without reopening committed recovery history.
    for (const { name, error } of log.discover().evidence) noted(error, `Reading document save ${name}`);
  }

  // Indexing works from a known view plus the observations it commits, then refreshes before departures.
  withSnapshot = async <T>(dealId: string, run: () => Promise<T>) => {
    this.read(dealId, true);
    return this.indexing.run(dealId, run);
  };

  retry = (dealId: string, saveId: string) => {
    const outcome = folderSave(() => this.stream(dealId).retry(saveId));
    const result = saveDelivery(outcome, 'journal');
    const previous = this.deliveries.get(dealId)?.saves.filter(({ id }) => id !== saveId) ?? [];
    const saves = [...previous, ...result.delivery.saves];
    this.deliveries.set(dealId, { incomplete: saves.length > 0, saves });
    if (outcome.status !== 'committed') return result;
    this.rereadCommitted(dealId, saveId);
    const effects = this.delivery(dealId)?.saves.filter(({ id }) => id === saveId) ?? [];
    return { ...result, delivery: { incomplete: effects.length > 0, saves: effects } };
  };

  private rereadCommitted(dealId: string, saveId: string) {
    try {
      this.read(dealId, true);
    } catch (error) {
      this.cache.delete(dealId);
      this.roomHints.delete(dealId);
      this.showEffects(dealId, [projectionFailure(saveId, error)]);
    }
  }

  delivery = (dealId: string) => {
    if (!this.deliveries.has(dealId)) {
      try {
        this.read(dealId);
      } catch (error) {
        noted(error, 'Reading document delivery status');
      }
    }
    const delivery = this.deliveries.get(dealId);
    const effects = this.attachments?.heldEffects(dealId) ?? [];
    if (!effects.length) return delivery;
    const { saves } = deliveryOf({ drafts: [], held: [], incomplete: false }, 'journal', effects);
    return { incomplete: true, saves: [...(delivery?.saves ?? []), ...saves] };
  };

  goneFromEveryScope = (ids: readonly string[]) => goneFromEveryScope(this.options.shared, this.read, ids);
}

export function documentJournal(options: JournalOptions, attachments?: JournalAttachments) {
  return new DocumentJournal(options, attachments);
}
