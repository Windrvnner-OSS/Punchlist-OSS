/**
 * Keeps the model service's file store within its limit.
 *
 * The store holds a limited number of files (500 unless set otherwise). A document is uploaded when it is first needed,
 * and when room is needed the documents that were used longest ago are taken out. A document taken out is uploaded
 * again the next time it is needed; nothing is lost, because the files themselves stay in the deal's folders.
 *
 * Every file this app uploads carries the document's id at the front of its name, so a copy of the app on another PC
 * recognizes it. A file in the store that does not carry one was put there by something else (the person's own
 * files): it is never removed, and it does not count toward the limit, which is on the app's own files only (decisions:
 * "The app counts only its own files there").
 */
import { namedFailure } from './aiFailure';
import { isChecklistRefusal, requireRunningChecklist } from './checklistRunState';
import type { ModelService } from './service';
import type { Folder } from './logRepository';
import { control } from '../control';
import { noted } from '../ports/errorNotes';
import { confirmSourceGroups } from './presentSources';
import { MissingSourceRead, type PresenceCheck } from './presence';
import { whenSettled } from '../domain/errors';
import { errorText } from '../domain/result';
import { isStorableWorkbook } from './modelDocuments';
import { issuedFile, noteIssued, type Issued } from './issuedFiles';
import { lostByKey, somePresent } from './storeRestore';
import type { SourceRecord } from './sourceRecord';

const DEFAULT_LIMIT = control.limits.storedFiles;
const originalId = (key: string) => key.split('~', 1)[0];
const OURS = /^(doc_[0-9a-f]{24})(~(?:workbook|[0-9a-f]{64}))?__/;
export const storeName = (docId: string, name: string) => `${docId}__${name}`;

/** The original document identity is shared across its whole and paged preparations. */
export function fromStoreName(name: string): { docId: string; name: string } | null {
  const match = OURS.exec(name);
  return match ? { docId: match[1], name: name.slice(match[0].length) } : null;
}

interface Kept { fileId: string; usedAt: string }
/** what happened when one document was sent: it went, or the service rejected it (#1661) */
/** `reused`: the file was already in the store, so nothing was sent this time */
export type SendOutcome = { ok: true; reused?: true } | { ok: false; error: string };
type ConfirmWanted = (ids: readonly string[]) => Promise<PresenceCheck>;
export interface WantedDoc {
  confirm?: ConfirmWanted;
  /** Cached ids are checked at model dispatch. New uploads still need a verified local file. */
  confirmAtDispatch?: true;
  check?: () => void;
  docId: string;
  variant?: string;
  uploadName?: string;
  name: string;
  read: () => Uint8Array | Promise<Uint8Array>;
  /** #411: where the bytes come from, so the file can be uploaded again if the service no longer holds it */
  source?: SourceRecord;
  /** told what happened to this document, once its send has been tried (#1661) */
  sent?: (outcome: SendOutcome) => void;
  /** The file's own size in bytes, for the size guard (`limits.fileMB`). A cut of a file leaves it out. */
  size?: number;
}

/**
 * The service rejected this file, as against being busy, signed out or out of reach: a connector's own `rejected`
 * (a file it could not process) or an HTTP 400, 413, 415 or 422 answer to the upload.
 */
const REJECTING_STATUS = [400, 413, 415, 422];
const rejected = (e: unknown) => {
  const { code, status } = (e ?? {}) as { code?: string; status?: number };
  // a connector's own word that the service is out of reach wins over any status it carries
  if (code === 'unreachable') return false;
  return code === 'rejected' || (status !== undefined && REJECTING_STATUS.includes(status));
};

/**
 * Decision (docs/decisions.md, limits.fileMB): a file over the configured size is refused before any send, judged by
 * its own size so it is left out before the store plans room. It never reaches `doc.sent`, so it is never counted as
 * a failed send or labelled unreadable. A document with no size, or a cut of a file, is not judged.
 */
function refuseOversize(doc: WantedDoc): Error | undefined {
  const allowedBytes = control.limits.fileMB * 1024 * 1024;
  if (doc.size === undefined || doc.size <= allowedBytes) return undefined;
  const message = `${doc.name} is ${doc.size} bytes, which exceeds the maximum allowed ${allowedBytes} bytes`
    + ' (limits.fileMB); it was not sent';
  return Object.assign(new Error(message), { code: 'rejected' });
}

type WantedMissing = (doc: WantedDoc, reason: string) => void;

/** One presence pass per deal, inside the store queue, before trusting any provider copy. */
function presentWanted(
  docs: WantedDoc[], check: (doc: WantedDoc) => boolean, missing?: WantedMissing,
): Promise<WantedDoc[]> {
  return confirmSourceGroups(
    docs, (doc) => check(doc) ? doc.confirm : undefined, (doc) => doc.docId,
    (confirm, ids) => confirm(ids), (doc, reason) => {
      noted(new Error(reason), 'preparing the model store');
      missing?.(doc, reason);
    },
  );
}

type UploadResult = { ok: true; fileId: string } | { ok: false; error: unknown };

type HandleUploadFailure = (doc: WantedDoc, error: unknown) => void;

export class StoreKeeper {
  private kept = new Map<string, Kept>();                   // docId → where it is in the store and when it was last used
  private readonly encoded = new WeakMap<Kept, Kept & { text: string }>();
  /** #411: the entries this keeper uploaded itself, which it knows were processed (another PC's may still be) */
  private readonly uploadedHere = new WeakSet<Kept>();
  /** reads a source again from disk (set once the documents exist) */
  reread?: (source: SourceRecord) => Promise<WantedDoc>;
  /** throws when a source is no longer in its deal or place (set with `reread`) */
  present?: (source: SourceRecord) => Promise<void>;
  private lookedAt = -Infinity;                              // when the store itself was last looked at
  private recheckMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  private dirty = false;
  private limit: number;
  private clock: () => string;
  /** `recheckMs`: how long what this PC remembers of the store is trusted before the store is asked again (another PC may have changed it) */
  constructor(
    private svc: Pick<ModelService, 'upload' | 'remove' | 'list' | 'prepareWorkbook' | 'ready'>,
    private local: Folder,
    opts: { limit?: number; clock?: () => string; recheckMs?: number } = {},
  ) {
    this.limit = opts.limit ?? DEFAULT_LIMIT; this.clock = opts.clock ?? (() => new Date().toISOString()); this.recheckMs = opts.recheckMs ?? 60_000;
    try {
      for (const [docId, k] of Object.entries(JSON.parse(local.read('store.json') ?? '{}') as Record<string, Kept>))
        if (k?.fileId) this.kept.set(docId, k);
    } catch (error) {
      noted(error, 'reading the kept store files'); /* rebuilt from the store itself on the first check */
    }
  }
  private save(requireWrite: boolean) {
    try {
      this.local.write('store.json', this.snapshot());
    } catch (error) {
      if (requireWrite) throw error;
      noted(error, 'saving the kept store files');
      // the store itself is the record; this is only when each was last used
    }
  }
  /** Keep the same durable JSON, encoding only the provider copies whose use or identity changed. */
  private snapshot(): string {
    let text = '{';
    let separator = '';
    for (const [docId, entry] of this.kept) {
      const { fileId, usedAt } = entry;
      let cached = this.encoded.get(entry);
      if (!cached || cached.fileId !== fileId || cached.usedAt !== usedAt) {
        cached = { fileId, usedAt, text: `${JSON.stringify(docId)}:${JSON.stringify(entry)}` };
        this.encoded.set(entry, cached);
      }
      text += separator + cached.text;
      separator = ',';
    }
    return text + '}';
  }

  /** one thing at a time: two answers running together must not both count the same free place */
  private serial<T>(run: () => Promise<T>, requireWrite = false): Promise<T> {
    const persist = async () => {
      let finished = false;
      try {
        const result = await run();
        finished = true;
        return result;
      } finally {
        if (this.dirty) {
          this.save(requireWrite && finished);
          this.dirty = false;
        }
      }
    };
    const next = this.queue.then(persist, persist);
    this.queue = whenSettled(next);
    return next;
  }

  // #417: Only service calls get a provider and model label.
  private async providerCall<T>(call: () => Promise<T>, model?: string): Promise<T> {
    try {
      return await call();
    } catch (error) {
      throw model === undefined ? error : namedFailure(error, model);
    }
  }

  private key(doc: WantedDoc): string {
    if (doc.variant) return `${doc.docId}~${doc.variant}`;
    // Keep the numbered direct text separate from the original workbook store representation.
    return this.svc.prepareWorkbook && isStorableWorkbook(doc.name) ? `${doc.docId}~workbook` : doc.docId;
  }

  private uploadName(doc: WantedDoc): string {
    return storeName(this.key(doc), doc.uploadName ?? doc.name);
  }

  /** Look at what is really in the store: forget what has gone, take note of what another PC uploaded, count the rest. */
  private async look(model?: string) {
    const listed = await this.providerCall(() => this.svc.list(), model);
    const there = new Map(listed.map((f) => [f.id, f.name]));
    for (const [docId, k] of this.kept) {
      if (!there.has(k.fileId) && this.kept.delete(docId)) this.dirty = true;
    }
    const known = new Set([...this.kept.values()].map((k) => k.fileId));
    for (const f of listed) {
      if (known.has(f.id)) continue;
      const ours = OURS.exec(f.name);
      if (!ours) continue;                                                  // someone else's: left alone, and not counted
      const key = `${ours[1]}${ours[2] ?? ''}`;
      const have = this.kept.get(key);
      if (!have) {
        // Another PC uploaded this file. Its last use is unknown here, so it goes first.
        this.kept.set(key, { fileId: f.id, usedAt: '' });
        this.dirty = true;
        known.add(f.id);
        continue;
      }
      // two copies of one document (two PCs uploaded it at once): every PC keeps the same one, so they do not undo each other
      const [stay, go] = have.fileId < f.id ? [have.fileId, f.id] : [f.id, have.fileId];
      this.keepFile(have, stay);
      known.add(stay);
      await this.providerCall(() => this.svc.remove(go), model)
        .catch((error) => noted(error, 'removing a surplus store file'));
    }
    this.lookedAt = Date.now();
  }
  /** Take out the documents used longest ago until `room` more will fit. Returns how many were taken out. */
  private async free(room: number, keep: Set<string>, model?: string): Promise<number> {
    let out = 0;
    const oldest = () => [...this.kept.entries()].filter(([docId]) => !keep.has(docId)).sort((a, b) => (a[1].usedAt < b[1].usedAt ? -1 : a[1].usedAt > b[1].usedAt ? 1 : a[0] < b[0] ? -1 : 1));
    for (const [docId, k] of oldest()) {
      if (this.kept.size + room <= this.limit) break;
      await this.providerCall(() => this.svc.remove(k.fileId), model);
      this.kept.delete(docId);
      this.dirty = true;
      out++;
    }
    return out;
  }

  /** Only the provider call can produce an upload failure (#417). */
  private async upload(name: string, bytes: Uint8Array, model?: string): Promise<UploadResult> {
    try {
      return { ok: true, fileId: await this.providerCall(() => this.svc.upload({ name, bytes }), model) };
    } catch (error) {
      if (!rejected(error)) throw error;
      return { ok: false, error };
    }
  }

  private async uploadAll(
    docs: WantedDoc[], onFailure?: HandleUploadFailure, model?: string, missing?: WantedMissing,
  ): Promise<Set<string>> {
    const uploaded = new Set<string>();
    for (const doc of docs) {
      const bytes = await this.readForUpload(doc, missing);
      if (!bytes) continue;
      requireRunningChecklist();
      const name = this.uploadName(doc);
      const result = await this.upload(name, bytes, model);
      if (!result.ok) {
        doc.sent?.({ ok: false, error: errorText(result.error) });
        if (!onFailure) throw result.error;
        onFailure(doc, result.error);
        continue;
      }
      uploaded.add(doc.docId);
      this.keepUpload(this.key(doc), result.fileId);
      doc.sent?.({ ok: true });
    }
    return uploaded;
  }
  /** The documents left once oversize ones are reported (thrown when there is no handler); a stored copy stays. */
  private withoutOversized(docs: WantedDoc[], onFailure?: HandleUploadFailure): WantedDoc[] {
    return docs.filter((doc) => {
      const refusal = this.kept.has(this.key(doc)) ? undefined : refuseOversize(doc);
      if (!refusal) return true;
      if (!onFailure) throw refusal;
      onFailure(doc, refusal);
      return false;
    });
  }

  /** The document's bytes, or undefined when its source is gone (reported through `missing`). */
  private async readForUpload(doc: WantedDoc, missing?: WantedMissing): Promise<Uint8Array | undefined> {
    try {
      return await doc.read();
    } catch (error) {
      if (!(error instanceof MissingSourceRead)) throw error;
      noted(error, 'reading a document for the model store');
      if (missing) await this.reportMissing(doc, error, missing);
      return undefined;
    }
  }
  private async reportMissing(doc: WantedDoc, error: MissingSourceRead, missing: WantedMissing) {
    const confirmed = await doc.confirm?.([doc.docId]);
    const reason = confirmed?.missing.find(({ docId }) => docId === doc.docId)?.reason;
    missing(doc, reason ?? error.message);
  }

  /**
   * Make sure these documents are in the store, uploading the ones that are not, and mark them all as used now.
   * Returns the store's id for each. Fails, uploading and removing nothing, if they cannot all be in the store at once.
   */
  ensure(
    docs: WantedDoc[], onFailure?: HandleUploadFailure, excluded?: (docId: string) => boolean, model?: string,
    missing?: WantedMissing,
  ): Promise<Record<string, string>> {
    return this.serial(async () => {
      // An earlier queued checklist upload can have rejected this source while this request waited (#417).
      const eligible = excluded ? docs.filter(({ docId }) => !excluded(docId)) : docs;
      if (excluded && !eligible.length) return {};
      for (const doc of eligible) doc.check?.();
      if (Date.now() - this.lookedAt >= this.recheckMs) await this.look(model);
      const confirmed = await presentWanted(eligible,
        (doc) => !doc.confirmAtDispatch || !this.kept.has(this.key(doc)), missing);
      const unstored = confirmed.filter((doc) => !this.kept.has(this.key(doc)));
      const checkedForUpload = new Set(unstored.map((doc) => doc.docId));
      await this.settlePeerCopies(confirmed, model);      // only the documents this call will send, as confirmed above
      // after settling: a peer copy found gone is now a document to upload, and the size guard judges it
      const present = this.withoutOversized(confirmed, onFailure);
      const want = new Map(present.map((d) => [d.docId, d]));
      const keep = new Set(present.map((doc) => this.key(doc)));
      const short = () => [...want.values()].filter((d) => !this.kept.has(this.key(d)));
      if (short().length && this.kept.size + short().length > this.limit) {
        // Before anything is taken out, be sure of what is there.
        await this.look(model);
        await this.settlePeerCopies([...want.values()], model);  // a copy that look adopted is checked like any other
        if (want.size > this.limit) throw new Error(`These ${want.size} documents cannot all be loaded at once: the store holds ${this.limit}.`);
        await this.free(short().length, keep, model);
      }
      const pending = await presentWanted(short(), (doc) => !checkedForUpload.has(doc.docId), missing);
      const uploaded = await this.uploadAll(pending, onFailure, model, missing);
      return this.recordUses(await this.readyToUse(want, uploaded, pending.length > 0, missing), uploaded);
    }, !!onFailure);
  }
  /**
   * A copy another PC uploaded, not used here yet, may still be processing: it is waited for (every copy at once), and
   * one the service rejected is taken out of the store and the document is uploaded here (#411).
   */
  private async settlePeerCopies(docs: WantedDoc[], model?: string): Promise<void> {
    const peers = docs.flatMap((doc) => {
      const kept = this.kept.get(this.key(doc));
      return kept && kept.usedAt === '' && this.svc.ready ? [{ key: this.key(doc), kept }] : [];
    });
    // every wait ends before the keeper takes another call, whatever the first to fail did
    const waits = await Promise.allSettled(peers.map(({ key, kept }) => this.settlePeerCopy(key, kept, model)));
    const failed = waits.filter((wait): wait is PromiseRejectedResult => wait.status === 'rejected');
    // the first failure ends the call; every other one is kept in the log
    for (const other of failed.slice(1)) noted(other.reason, 'waiting for another copy another PC uploaded');
    if (failed.length) throw failed[0].reason;
  }

  private async settlePeerCopy(key: string, kept: Kept, model?: string): Promise<void> {
    try {
      await this.providerCall(() => this.svc.ready!(kept.fileId), model);
    } catch (error) {
      const { code, status } = error as { code?: unknown; status?: unknown };
      // a copy the service no longer has is forgotten, as a look forgets it: this PC uploads the file
      if (status === 404) {
        noted(error, 'a copy another PC uploaded that the service no longer has');
        return this.forget(key);
      }
      // only a file the service rejected is of no use; one that is slow or whose lookup failed is the service's
      // answer to this call, and the other PC may still be waiting for the copy
      if (code !== 'rejected') throw error;
      noted(error, 'a copy another PC uploaded that the service could not process');
      // left listed, it would win a duplicate cleanup against this PC's own upload
      await this.providerCall(() => this.svc.remove(kept.fileId), model);
      this.forget(key);
    }
  }

  private forget(key: string): void {
    this.kept.delete(key);
    this.dirty = true;
  }

  /** An await for another upload must not authorize stale reuse of an already-uploaded copy. */
  private async readyToUse(
    wanted: Map<string, WantedDoc>, uploaded: Set<string>, waited: boolean, missing?: WantedMissing,
  ): Promise<WantedDoc[]> {
    const docs = [...wanted.values()];
    if (!waited) return docs;
    const cached = docs.filter((doc) => !uploaded.has(doc.docId) && this.kept.has(this.key(doc)));
    const confirmed = await presentWanted(cached, (doc) => !doc.confirmAtDispatch, missing);
    const present = new Set(confirmed.map(({ docId }) => docId));
    return docs.filter(({ docId }) => uploaded.has(docId) || present.has(docId));
  }

  private recordUses(wanted: Iterable<WantedDoc>, uploaded: Set<string>): Record<string, string> {
    const now = this.clock();
    const ids: Record<string, string> = {};
    for (const doc of wanted) {
      const kept = this.kept.get(this.key(doc));
      if (!kept) continue;
      if (!uploaded.has(doc.docId)) doc.sent?.({ ok: true, reused: true });
      if (kept.usedAt !== now) this.dirty = true;
      kept.usedAt = now;
      noteIssued(kept.fileId, this.key(doc), doc.source ? [doc.source] : []);
      ids[doc.docId] = kept.fileId;
    }
    return ids;
  }

  /** the copy every PC keeps of a document; unless this keeper uploaded it, it is not known to be processed */
  private keepFile(have: Kept, fileId: string) {
    if (have.fileId === fileId) return;
    have.fileId = fileId;
    have.usedAt = '';                    // a copy this PC has not used: it waits for the service to process it first
    this.dirty = true;
    this.uploadedHere.delete(have);
  }

  /** a file this keeper uploaded under `key` is in the list now */
  private keepUpload(key: string, fileId: string): Kept {
    const entry = { fileId, usedAt: this.clock() };
    this.kept.set(key, entry);
    this.uploadedHere.add(entry);
    this.dirty = true;
    return entry;
  }

  /**
   * #411: a call sends files the service refused as missing. Of the files this job was given, the ones the store no
   * longer lists are read again from their sources and uploaded again (a file that is still listed is left alone).
   * Nothing is taken out of the store. An id this job was not given is left out. Returns each given id's id now.
   * Every file that can be put back is, then the failures of the others are thrown together.
   */
  restore(fileIds: string[], model?: string): Promise<Map<string, string>> {
    return this.serial(async () => {
      const listed = new Set((await this.providerCall(() => this.svc.list(), model)).map(({ id }) => id));
      const now = new Map<string, string>();
      const failures: unknown[] = [];
      await this.sourcesStillThere(fileIds, listed, failures);
      for (const { key, ids, sources } of lostByKey(fileIds, listed)) {
        try {
          const fileId = await this.fileAgain({ key, sources }, listed, model);
          for (const id of ids) now.set(id, fileId);
        } catch (error) {
          noted(error, 'uploading a file the service lost again');
          failures.push(error);
        }
      }
      const stopped = failures.find(isChecklistRefusal);        // a stopped round is raised as it is
      if (stopped) throw stopped;
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, 'Several lost files could not be uploaded again');
      return now;
    });
  }

  /** a file still listed is not sent again when none of its sources is in the deal any more, as a first send checks */
  private async sourcesStillThere(fileIds: string[], listed: ReadonlySet<string>, failures: unknown[]): Promise<void> {
    for (const id of new Set(fileIds)) {
      const issued = listed.has(id) ? issuedFile(id) : undefined;
      if (!issued) continue;
      try {
        await somePresent(this.present, issued.sources);
      } catch (error) {
        failures.push(error);
      }
    }
  }

  private async fileAgain({ key, sources }: Issued, listed: ReadonlySet<string>, model?: string): Promise<string> {
    const current = this.kept.get(key);
    // a copy this keeper uploaded and the store lists was put back by another call; a peer's may still be processing
    if (current && listed.has(current.fileId) && this.uploadedHere.has(current)) {
      await somePresent(this.present, sources);   // this job's own source, not the other job's that put it back
      noteIssued(current.fileId, key, sources);   // this job can put the copy back again too
      return current.fileId;
    }
    const fileId = await this.uploadAgain(key, sources, model);
    noteIssued(fileId, key, sources);
    return fileId;
  }

  /** the first source that can still be read is uploaded; the others' failures are noted, all are thrown if none can */
  private async uploadAgain(key: string, sources: readonly SourceRecord[], model?: string): Promise<string> {
    const failures: unknown[] = [];
    for (const source of sources) {
      try {
        const fileId = await this.uploadSource(key, source, model);
        for (const earlier of failures) noted(earlier, 'reading a source of a file again');
        return this.keepUpload(key, fileId).fileId;
      } catch (error) {
        if (isChecklistRefusal(error)) {                  // a stopped round ends the recovery, as it is
          for (const earlier of failures) noted(earlier, 'reading a source of a file again before a round stopped');
          throw error;
        }
        failures.push(error);
      }
    }
    throw failures.length === 1 ? failures[0] : new AggregateError(failures, 'No source of the file could be read');
  }

  /** read one source again, check it is the document stored under `key`, and upload it */
  private async uploadSource(key: string, source: SourceRecord, model?: string): Promise<string> {
    if (!this.reread) throw new Error('A file cannot be read again: no way to read its source was given.');
    const doc = await this.reread(source);
    if (this.key(doc) !== key) throw new MissingSourceRead(doc.name);
    const [present] = await presentWanted([doc], () => true);   // as `ensure` does before a read
    const refusal = refuseOversize(doc);
    if (refusal) throw refusal;
    if (!present) throw new MissingSourceRead(doc.name);
    const bytes = await doc.read();
    requireRunningChecklist();                                     // as `uploadAll` does, once the bytes are read
    const result = await this.upload(this.uploadName(doc), bytes, model);
    if (!result.ok) throw result.error;
    return result.fileId;
  }

  /** Remove provider copies proven gone and enforce the existing capacity limit. */
  trim(gone?: (ids: string[]) => ReadonlySet<string>): Promise<number> {
    return this.serial(async () => {
      await this.look();
      let removed = 0;
      const goneIds = gone?.(this.loaded());
      for (const [key, file] of this.kept) {
        if (!goneIds?.has(originalId(key))) continue;
        await this.svc.remove(file.fileId);
        this.kept.delete(key);
        this.dirty = true;
        removed++;
      }
      return removed + await this.free(0, new Set());
    });
  }
  /** the documents in the store right now, as far as this PC knows without asking */
  loaded(): string[] { return [...new Set([...this.kept.keys()].map(originalId))]; }
}
