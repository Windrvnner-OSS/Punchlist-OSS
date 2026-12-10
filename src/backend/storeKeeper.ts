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
import type { ModelService } from './service';
import type { Folder } from './logRepository';
import { control } from '../control';
import { noted } from '../ports/errorNotes';
import { confirmSourceGroups } from './presentSources';
import { MissingSourceRead, type PresenceCheck } from './presence';
import { whenSettled } from '../domain/errors';

const DEFAULT_LIMIT = control.limits.storedFiles;
const OURS = /^(doc_[0-9a-f]{24})__/;
export const storeName = (docId: string, name: string) => `${docId}__${name}`;
/** the document a file in the store belongs to, and the name the file had in the folder; null for a file this app did not upload */
export const fromStoreName = (name: string): { docId: string; name: string } | null => { const m = OURS.exec(name); return m ? { docId: m[1], name: name.slice(m[0].length) } : null; };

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
  name: string;
  read: () => Uint8Array | Promise<Uint8Array>;
  /** told what happened to this document, once its send has been tried (#1661) */
  sent?: (outcome: SendOutcome) => void;
}

/**
 * The service rejected this file, as against being busy, signed out or out of reach: a connector's own `rejected`
 * (a file it could not process) or an HTTP 400, 413, 415 or 422 answer to the upload.
 */
const REJECTING_STATUS = [400, 413, 415, 422];
const rejected = (e: unknown) => {
  const { code, status } = e as { code?: string; status?: number };
  // a connector's own word that the service is out of reach wins over any status it carries
  if (code === 'unreachable') return false;
  return code === 'rejected' || (status !== undefined && REJECTING_STATUS.includes(status));
};

/** One presence pass per deal, inside the store queue, before trusting any provider copy. */
function presentWanted(docs: WantedDoc[], check: (doc: WantedDoc) => boolean): Promise<WantedDoc[]> {
  return confirmSourceGroups(
    docs, (doc) => check(doc) ? doc.confirm : undefined, (doc) => doc.docId,
    (confirm, ids) => confirm(ids), (_doc, reason) => noted(new Error(reason), 'preparing the model store'),
  );
}

type HandleUploadFailure = (doc: WantedDoc, error: unknown) => void;

export class StoreKeeper {
  private kept = new Map<string, Kept>();                   // docId → where it is in the store and when it was last used
  private readonly encoded = new WeakMap<Kept, Kept & { text: string }>();
  private lookedAt = -Infinity;                              // when the store itself was last looked at
  private recheckMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  private limit: number;
  private clock: () => string;
  /** `recheckMs`: how long what this PC remembers of the store is trusted before the store is asked again (another PC may have changed it) */
  constructor(private svc: Pick<ModelService, 'upload' | 'remove' | 'list'>, private local: Folder, opts: { limit?: number; clock?: () => string; recheckMs?: number } = {}) {
    this.limit = opts.limit ?? DEFAULT_LIMIT; this.clock = opts.clock ?? (() => new Date().toISOString()); this.recheckMs = opts.recheckMs ?? 60_000;
    try {
      for (const [docId, k] of Object.entries(JSON.parse(local.read('store.json') ?? '{}') as Record<string, Kept>))
        if (k?.fileId) this.kept.set(docId, k);
    } catch (error) {
      noted(error, 'reading the kept store files'); /* rebuilt from the store itself on the first check */
    }
  }
  private save() {
    try {
      this.local.write('store.json', this.snapshot());
    } catch (error) {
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
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = whenSettled(next);
    return next;
  }

  /** Look at what is really in the store: forget what has gone, take note of what another PC uploaded, count the rest. */
  private async look() {
    const listed = await this.svc.list(); const there = new Map(listed.map((f) => [f.id, f.name]));
    for (const [docId, k] of this.kept) if (!there.has(k.fileId)) this.kept.delete(docId);
    const known = new Set([...this.kept.values()].map((k) => k.fileId));
    for (const f of listed) {
      if (known.has(f.id)) continue;
      const ours = fromStoreName(f.name);
      if (!ours) continue;                                                  // someone else's: left alone, and not counted
      const have = this.kept.get(ours.docId);
      if (!have) { this.kept.set(ours.docId, { fileId: f.id, usedAt: '' }); known.add(f.id); continue; }   // uploaded from another PC: when it was last used is not known here, so it goes first
      // two copies of one document (two PCs uploaded it at once): every PC keeps the same one, so they do not undo each other
      const [stay, go] = have.fileId < f.id ? [have.fileId, f.id] : [f.id, have.fileId];
      have.fileId = stay;
      known.add(stay);
      await this.svc.remove(go).catch((error) => noted(error, 'removing a surplus store file'));
    }
    this.lookedAt = Date.now(); this.save();
  }
  /** Take out the documents used longest ago until `room` more will fit. Returns how many were taken out. */
  private async free(room: number, keep: Set<string>): Promise<number> {
    let out = 0;
    const oldest = () => [...this.kept.entries()].filter(([docId]) => !keep.has(docId)).sort((a, b) => (a[1].usedAt < b[1].usedAt ? -1 : a[1].usedAt > b[1].usedAt ? 1 : a[0] < b[0] ? -1 : 1));
    for (const [docId, k] of oldest()) {
      if (this.kept.size + room <= this.limit) break;
      await this.svc.remove(k.fileId); this.kept.delete(docId); out++;
    }
    if (out) this.save();
    return out;
  }

  /** Upload one document, telling it what came of it: a service refusal is reported with its exact text. */
  private async upload(d: WantedDoc): Promise<string> {
    const bytes = await d.read();
    try {
      const fileId = await this.svc.upload({ name: storeName(d.docId, d.name), bytes });
      d.sent?.({ ok: true });
      return fileId;
    } catch (e) {
      if (rejected(e)) d.sent?.({ ok: false, error: (e as Error).message });
      throw e;
    }
  }
  /** Upload each of these documents and keep where it went; returns the ids of the ones uploaded. */
  private async uploadAll(docs: WantedDoc[], onFailure?: HandleUploadFailure): Promise<Set<string>> {
    const uploaded = new Set<string>();
    for (const d of docs) {
      try {
        const fileId = await this.upload(d);
        uploaded.add(d.docId);
        this.kept.set(d.docId, { fileId, usedAt: this.clock() });
        this.save();
      } catch (error) {
        if (error instanceof MissingSourceRead) {
          noted(error, 'reading a document for the model store');
          continue;
        }
        if (!onFailure) throw error;
        onFailure(d, error);
      }
    }
    return uploaded;
  }
  /**
   * Make sure these documents are in the store, uploading the ones that are not, and mark them all as used now.
   * Returns the store's id for each. Fails, uploading and removing nothing, if they cannot all be in the store at once.
   */
  ensure(docs: WantedDoc[], onFailure?: HandleUploadFailure): Promise<Record<string, string>> {
    return this.serial(async () => {
      for (const doc of docs) doc.check?.();
      if (Date.now() - this.lookedAt >= this.recheckMs) await this.look();
      const present = await presentWanted(docs, (doc) => !doc.confirmAtDispatch || !this.kept.has(doc.docId));
      const checkedForUpload = new Set(present.filter((doc) => !this.kept.has(doc.docId)).map((doc) => doc.docId));
      const want = new Map(present.map((d) => [d.docId, d]));
      const keep = new Set(want.keys());
      const short = () => [...want.values()].filter((d) => !this.kept.has(d.docId));
      if (short().length && this.kept.size + short().length > this.limit) {
        await this.look();                                                    // before anything is taken out, be sure of what is there
        if (want.size > this.limit) throw new Error(`These ${want.size} documents cannot all be loaded at once: the store holds ${this.limit}.`);
        await this.free(short().length, keep);
      }
      const pending = await presentWanted(short(), (doc) => !checkedForUpload.has(doc.docId));
      const uploaded = await this.uploadAll(pending, onFailure);
      return this.recordUses(await this.readyToUse(want, uploaded, pending.length > 0), uploaded);
    });
  }
  /** An await for another upload must not authorize stale reuse of an already-uploaded copy. */
  private async readyToUse(
    wanted: Map<string, WantedDoc>, uploaded: Set<string>, waited: boolean,
  ): Promise<WantedDoc[]> {
    const docs = [...wanted.values()];
    if (!waited) return docs;
    const cached = docs.filter(({ docId }) => !uploaded.has(docId) && this.kept.has(docId));
    const present = new Set((await presentWanted(cached, (doc) => !doc.confirmAtDispatch)).map(({ docId }) => docId));
    return docs.filter(({ docId }) => uploaded.has(docId) || present.has(docId));
  }

  private recordUses(wanted: Iterable<WantedDoc>, uploaded: Set<string>): Record<string, string> {
    const now = this.clock();
    const ids: Record<string, string> = {};
    for (const doc of wanted) {
      const kept = this.kept.get(doc.docId);
      if (!kept) continue;
      if (!uploaded.has(doc.docId)) doc.sent?.({ ok: true, reused: true });
      kept.usedAt = now;
      ids[doc.docId] = kept.fileId;
    }
    this.save();
    return ids;
  }

  /** Remove provider copies proven gone and enforce the existing capacity limit. */
  trim(gone?: (ids: string[]) => ReadonlySet<string>): Promise<number> {
    return this.serial(async () => {
      await this.look();
      let removed = 0;
      for (const id of gone?.(this.loaded()) ?? []) {
        const file = this.kept.get(id);
        if (!file) continue;
        await this.svc.remove(file.fileId);
        this.kept.delete(id);
        this.save();
        removed++;
      }
      return removed + await this.free(0, new Set());
    });
  }
  /** the documents in the store right now, as far as this PC knows without asking */
  loaded(): string[] { return [...this.kept.keys()]; }
}
