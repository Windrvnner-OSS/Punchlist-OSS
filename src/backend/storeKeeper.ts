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
import { requireRunningChecklist } from './checklistRunState';
import type { ModelService } from './service';
import type { Folder } from './logRepository';
import { control } from '../control';
import { noted } from '../ports/errorNotes';
import { confirmSourceGroups } from './presentSources';
import { MissingSourceRead, type PresenceCheck } from './presence';
import { whenSettled } from '../domain/errors';
import { errorText } from '../domain/result';
import { isStorableWorkbook } from './modelDocuments';
import { samePlace, withSource, type SourceRecord } from './sourceRecord';

const DEFAULT_LIMIT = control.limits.storedFiles;
const originalId = (key: string) => key.split('~', 1)[0];
const OURS = /^(doc_[0-9a-f]{24})(~(?:workbook|[0-9a-f]{64}))?__/;
export const storeName = (docId: string, name: string) => `${docId}__${name}`;

/** The original document identity is shared across its whole and paged preparations. */
export function fromStoreName(name: string): { docId: string; name: string } | null {
  const match = OURS.exec(name);
  return match ? { docId: match[1], name: name.slice(match[0].length) } : null;
}

interface Kept { fileId: string; usedAt: string; sources?: SourceRecord[] }
/** #411: a file id this keeper replaced, with what it takes to upload the file again if a call still sends the id */
type Replaced = { key: string; sources: SourceRecord[] };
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
  /** #411: where the bytes come from, so the file can be uploaded again when the service lost it */
  source?: SourceRecord;
  /** told what happened to this document, once its send has been tried (#1661) */
  sent?: (outcome: SendOutcome) => void;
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
  /**
   * #411: the ids this keeper replaced (a file uploaded again, or a duplicate removed), for a call that still sends
   * the old one. Kept in memory for the process only, and for one generation of each file.
   */
  private readonly replaced = new Map<string, Replaced>();
  /** reads a source again (set once the documents exist) */
  reread?: (source: SourceRecord) => Promise<WantedDoc>;
  private lookedAt = -Infinity;                              // when the store itself was last looked at
  private recheckMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  private dirty = false;
  private limit: number;
  private clock: () => string;
  /** `recheckMs`: how long what this PC remembers of the store is trusted before the store is asked again (another PC may have changed it) */
  constructor(
    private svc: Pick<ModelService, 'upload' | 'remove' | 'list' | 'prepareWorkbook'>,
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
      const { fileId, usedAt, sources } = entry;
      let cached = this.encoded.get(entry);
      if (!cached || cached.fileId !== fileId || cached.usedAt !== usedAt || cached.sources !== sources) {
        cached = { fileId, usedAt, sources, text: `${JSON.stringify(docId)}:${JSON.stringify(entry)}` };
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

  /** the files the store no longer lists leave the list; they are returned, for another PC's upload that stands in */
  private forgetGone(there: Map<string, string>): Map<string, Kept> {
    const gone = new Map<string, Kept>();
    for (const [docId, k] of this.kept) {
      if (there.has(k.fileId)) continue;
      this.kept.delete(docId);
      gone.set(docId, k);
      this.dirty = true;
    }
    return gone;
  }

  /** Look at what is really in the store: forget what has gone, take note of what another PC uploaded, count the rest. */
  private async look(model?: string) {
    const listed = await this.providerCall(() => this.svc.list(), model);
    const there = new Map(listed.map((f) => [f.id, f.name]));
    const lost = this.forgetGone(there);
    const known = new Set([...this.kept.values()].map((k) => k.fileId));
    for (const f of listed) {
      if (known.has(f.id)) continue;
      const ours = OURS.exec(f.name);
      if (!ours) continue;                                                  // someone else's: left alone, and not counted
      const key = `${ours[1]}${ours[2] ?? ''}`;
      const have = this.kept.get(key);
      if (!have) {
        // Another PC uploaded this file. Its last use is unknown here, so it goes first.
        this.kept.set(key, { fileId: f.id, usedAt: '', ...this.takenOver(key, lost.get(key)) });
        this.dirty = true;
        known.add(f.id);
        continue;
      }
      // two copies of one document (two PCs uploaded it at once): every PC keeps the same one, so they do not undo each other
      const [stay, go] = have.fileId < f.id ? [have.fileId, f.id] : [f.id, have.fileId];
      if (have.fileId !== stay) this.dirty = true;
      if (have.sources?.length) this.replaced.set(go, { key, sources: have.sources });
      have.fileId = stay;
      known.add(stay);
      await this.providerCall(() => this.svc.remove(go), model)
        .catch((error) => noted(error, 'removing a surplus store file'));
    }
    this.lookedAt = Date.now();
  }
  /** #411: an upload by another PC stands in for a file just found gone: its sources carry over, the old id is named */
  private takenOver(key: string, gone?: Kept): Pick<Kept, 'sources'> {
    if (!gone?.sources?.length) return {};
    this.replaced.set(gone.fileId, { key, sources: gone.sources });
    return { sources: gone.sources };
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
      let bytes: Uint8Array;
      try {
        bytes = await doc.read();
      } catch (error) {
        if (!(error instanceof MissingSourceRead)) throw error;
        noted(error, 'reading a document for the model store');
        if (missing) await this.reportMissing(doc, error, missing);
        continue;
      }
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
      this.keepUpload(this.key(doc), result.fileId, withSource(this.kept.get(this.key(doc))?.sources, doc.source));
      doc.sent?.({ ok: true });
    }
    return uploaded;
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
      const present = await presentWanted(eligible,
        (doc) => !doc.confirmAtDispatch || !this.kept.has(this.key(doc)), missing);
      const checkedForUpload = new Set(present.filter((doc) => !this.kept.has(this.key(doc))).map((doc) => doc.docId));
      const want = new Map(present.map((d) => [d.docId, d]));
      const keep = new Set(present.map((doc) => this.key(doc)));
      const short = () => [...want.values()].filter((d) => !this.kept.has(this.key(d)));
      if (short().length && this.kept.size + short().length > this.limit) {
        // Before anything is taken out, be sure of what is there.
        await this.look(model);
        if (want.size > this.limit) throw new Error(`These ${want.size} documents cannot all be loaded at once: the store holds ${this.limit}.`);
        await this.free(short().length, keep, model);
      }
      const pending = await presentWanted(short(), (doc) => !checkedForUpload.has(doc.docId), missing);
      const uploaded = await this.uploadAll(pending, onFailure, model, missing);
      return this.recordUses(await this.readyToUse(want, uploaded, pending.length > 0, missing), uploaded);
    }, !!onFailure);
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
      this.addSource(kept, doc.source);
      ids[doc.docId] = kept.fileId;
    }
    return ids;
  }

  private addSource(kept: Kept, source?: SourceRecord) {
    const sources = withSource(kept.sources, source);
    if (sources.length === (kept.sources?.length ?? 0)) return;
    kept.sources = sources;
    this.dirty = true;
  }

  /** a file just uploaded under `key`: it is in the list now, with its sources */
  private keepUpload(key: string, fileId: string, sources: SourceRecord[]) {
    this.kept.set(key, { fileId, usedAt: this.clock(), ...(sources.length ? { sources } : {}) });
    this.dirty = true;
  }

  /**
   * #411: a call sends files the service refused as missing. Of these, the ones the store no longer lists are read
   * again from their sources and uploaded again; a file that is still listed is left alone. Nothing is taken out of
   * the store. An id this keeper holds no source for is left out. Returns each given id's id now.
   */
  restore(fileIds: string[], model?: string): Promise<Map<string, string>> {
    return this.serial(async () => {
      const listed = new Set((await this.providerCall(() => this.svc.list(), model)).map(({ id }) => id));
      const now = new Map<string, string>();
      for (const id of new Set(fileIds)) {
        const found = listed.has(id) ? undefined : this.lostFile(id);
        if (found) now.set(id, await this.fileAgain(id, found, model));
      }
      return now;
    });
  }

  /** the key and sources of a file id this keeper issued, whether it still holds it or replaced it */
  private lostFile(fileId: string): Replaced | undefined {
    const held = [...this.kept].find(([, entry]) => entry.fileId === fileId);
    if (held) return held[1].sources?.length ? { key: held[0], sources: held[1].sources } : undefined;
    return this.replaced.get(fileId);
  }

  private async fileAgain(id: string, { key, sources }: Replaced, model?: string): Promise<string> {
    const current = this.kept.get(key);
    // another call has put the file back already; a copy this PC never used may be another PC's, still processing
    if (current && current.fileId !== id && current.usedAt) return current.fileId;
    const fileId = await this.uploadAgain(key, sources, model);
    for (const [old, held] of this.replaced) if (held.key === key) this.replaced.delete(old);
    for (const old of new Set([id, ...current ? [current.fileId] : []])) this.replaced.set(old, { key, sources });
    return fileId;
  }

  /** the first source that can still be read is uploaded; if none can, the failures of all are kept together */
  private async uploadAgain(key: string, sources: SourceRecord[], model?: string): Promise<string> {
    const failures: unknown[] = [];
    for (const source of sources) {
      try {
        const doc = await this.reread!(source);
        if (this.key(doc) !== key) throw new MissingSourceRead(doc.name);
        const [present] = await presentWanted([doc], () => true);   // as `ensure` does before a read
        if (!present) throw new MissingSourceRead(doc.name);
        const result = await this.upload(this.uploadName(doc), await doc.read(), model);
        if (!result.ok) throw result.error;
        this.keepUpload(key, result.fileId, sources);
        return result.fileId;
      } catch (error) {
        noted(error, 'uploading a file again from one of its sources');
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    throw new AggregateError(failures, 'No source of the file could be read again');
  }

  /** a place that no longer exists (a preview's file) is taken off every file it was recorded for */
  forgetSource(from: SourceRecord['from']): Promise<void> {
    return this.serial(async () => {
      for (const entry of [...this.kept.values(), ...this.replaced.values()]) {
        const left = entry.sources?.filter((held) => !samePlace(held.from, from));
        if (left?.length === entry.sources?.length) continue;
        entry.sources = left?.length ? left : undefined;
        this.dirty = true;
      }
    });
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
