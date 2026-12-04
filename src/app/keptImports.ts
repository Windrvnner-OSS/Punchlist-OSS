import { fail, ok, type Result } from '../domain/result';
import type { KeptImportChange, KeptImportPart, KeptImports } from '../ports';

type Parts = Record<string, unknown>;
type Connection = 'opening' | 'ready' | 'memory' | 'unavailable';

/** Keep a file and its import choices together between dialog openings and app sessions. */
class ImportKeeper {
  private imports = new Map<string, Parts>();
  private queue: KeptImportChange[] = [];
  private connection: Connection = 'opening';
  /** Imports touched while loading win over their older parts on disk. */
  private touched = new Set<string>();
  /** A failed batch needs a complete snapshot or deletion on its next write. */
  private whole = new Set<string>();
  private owed = new Set<string>();
  private writing: Promise<boolean> | undefined;
  private checkpoints: ((saved: boolean) => void)[] = [];
  readonly ready: Promise<void>;

  constructor(private port?: KeptImports) {
    this.ready = this.restore();
  }

  get loaded() { return this.connection !== 'opening'; }

  private async restore() {
    if (!this.port) {
      this.connection = 'memory';
      return;
    }
    const state = await this.port.read(() => { void this.lateOpen(); }).catch(() => 'unavailable' as const);
    if (typeof state === 'string') {
      this.connection = state;
    } else {
      for (const { key, part, value } of state) {
        if (this.touched.has(key)) continue;
        const parts = this.imports.get(key) ?? {};
        parts[part] = value;
        this.imports.set(key, parts);
      }
      this.connection = 'ready';
      void this.flush();
    }
    if (this.connection !== 'unavailable') this.touched.clear();
  }

  private partsOf(key: string): KeptImportPart[] {
    return Object.entries(this.imports.get(key) ?? {}).map(([part, value]) => ({ key, part, value }));
  }

  private async lateOpen() {
    // A blocked store opens after the app has continued. The live window's state wins over the older snapshot.
    this.connection = 'ready';
    this.queue = [];
    const snapshot = [...this.imports.keys()].flatMap((key) => this.partsOf(key));
    if (!(await this.port!.write(snapshot, true))) {
      for (const key of this.imports.keys()) this.whole.add(key);
    }
  }

  /** Construct a batch only when its predecessor's result is known. */
  flush(retry = false): boolean | Promise<boolean> {
    if (this.writing) return this.writing.then(() => this.flush(retry));
    const recover = this.connection === 'unavailable' && retry;
    if (this.connection !== 'ready' && !recover) return !this.touched.size;
    if (!this.queue.length && !this.owed.size && !(retry && this.whole.size)) return true;
    const changes = this.takeBatch(retry);
    const checkpoints = this.checkpoints.splice(0);
    const written = this.port!.write(changes);
    const complete = (saved: boolean) => {
      if (!saved && recover) this.queue.unshift(...changes);
      if (!saved && !recover) this.markRefused(changes);
      if (saved && recover && !this.queue.length) this.touched.clear();
      for (const checkpoint of checkpoints) checkpoint(saved);
      return saved;
    };
    if (typeof written === 'boolean') return complete(written);
    this.writing = written.then(complete, () => complete(false)).finally(() => { this.writing = undefined; });
    return this.writing;
  }

  private markRefused(changes: KeptImportChange[]) {
    for (const { key } of changes) {
      if (this.imports.has(key)) this.whole.add(key);
      else this.owed.add(key);
    }
  }

  /** The checkpoint follows the batch containing it, even when an automatic flush starts that batch. */
  private checkpoint(): Promise<boolean> {
    if (!this.queue.length) return Promise.resolve(true);
    return new Promise((done) => {
      this.checkpoints.push(done);
      void this.flush();
    });
  }

  private takeBatch(retry: boolean): KeptImportChange[] {
    const dropped = [...this.owed].filter((key) => !this.imports.has(key));
    const keys = retry ? [...this.whole] : new Set(this.queue.map(({ key }) => key));
    const retries = [...keys].flatMap((key) => this.whole.delete(key) ? this.partsOf(key) : []);
    const changes = [...dropped.map((key) => ({ key, drop: true as const })), ...this.queue, ...retries];
    this.queue = [];
    this.owed.clear();
    return changes;
  }

  private later(change: KeptImportChange) {
    // #1739: A checkpoint cannot acknowledge choices made after a retained read failed.
    if (this.connection === 'opening' || this.connection === 'unavailable') this.touched.add(change.key);
    else if (this.connection !== 'ready') return;
    if (!this.queue.length) queueMicrotask(() => { void this.flush(); });
    if (this.whole.delete(change.key) && !('drop' in change)) {
      this.queue.push(...this.partsOf(change.key).filter(({ part }) => part !== change.part));
    }
    this.queue.push(change);
  }

  kept(key: string): Readonly<Parts> | undefined { return this.imports.get(key); }

  /** Each changed part is written once. Parts left out keep their earlier value. */
  keep(key: string, parts: Parts) {
    const was = this.imports.get(key) ?? {};
    const now = { ...was };
    this.imports.set(key, now); // A retry of the whole import takes the parts as they now are.
    for (const [part, value] of Object.entries(parts)) {
      if (Object.is(was[part], value) && part in was) continue;
      now[part] = value;
      this.later({ key, part, value });
    }
  }

  /** A checkpoint writes the whole import and waits for its transaction to finish. */
  async save(key: string, parts: Parts): Promise<boolean> {
    await this.ready;
    this.whole.add(key);
    this.keep(key, parts);
    if (this.whole.delete(key)) {
      for (const change of this.partsOf(key)) this.later(change);
    }
    if (this.connection !== 'ready') return this.connection === 'memory';
    return this.checkpoint();
  }

  /** Wait for the removal used by a journaled import. A refused write leaves the draft available. */
  async dropSaved(key: string): Promise<boolean> {
    await this.ready;
    if (this.connection === 'memory') {
      this.drop(key);
      return true;
    }
    if (this.connection !== 'ready') return false;
    const kept = this.imports.get(key);
    if (!kept) return true;
    this.later({ key, drop: true });
    if (!await this.checkpoint()) return false;
    if (this.imports.get(key) === kept) this.imports.delete(key);
    return true;
  }

  drop(key: string) {
    if (this.imports.delete(key)) this.later({ key, drop: true });
  }
}

let imports = new ImportKeeper();
export let keptImportsReady = imports.ready;

export function initializeKeptImports(port: KeptImports) {
  imports = new ImportKeeper(port);
  keptImportsReady = imports.ready;
}

export function areKeptImportsReady() { return imports.loaded; }

export function keptImport(key: string) { return imports.kept(key); }

export function keepImport(key: string, parts: Parts) { imports.keep(key, parts); }

export function saveImport(key: string, parts: Parts) { return imports.save(key, parts); }

export function flushKeptImports() { return imports.flush(true); }

export function dropImport(key: string) { imports.drop(key); }

export function dropSavedImport(key: string) { return imports.dropSaved(key); }

/** A deal's imports and each way into the firm's checklist keep their own choices. */
export const importKey = {
  qa: (dealId: string) => `qa:${dealId}`,
  issues: (dealId: string) => `issues:${dealId}`,
  checklist: (layer?: string, name?: string) => (layer ? `checklist:${layer}:${name ?? ''}` : 'checklist'),
} as const;

interface SubmissionActions<Submission> {
  admit?: () => Result<never> | undefined;
  importRows: (submission: Submission) => Promise<Result<unknown>>;
  keepLog: (submission: Submission) => Promise<Result<unknown>>;
  release: (correlation: string) => Promise<Result<boolean>>;
}

/** Keep the correlation durable before sending rows and until the file choice and completion have landed. */
export async function finishKeptSubmission<Submission extends { key: string; done?: boolean }>(
  key: string,
  submission: Submission,
  actions: SubmissionActions<Submission>,
  parts: Parts = {},
): Promise<Result<void>> {
  if (!(await saveImport(key, { ...parts, submission }))) {
    return fail({ kind: 'storageFull', message: 'Couldn’t keep this import on this PC. Nothing was imported.' });
  }
  const imported = await actions.importRows(submission);
  if (!imported.ok) return fail({ ...imported.error, message: `Couldn’t import: ${imported.error.message}` });
  const log = await actions.keepLog(submission);
  if (!log.ok) {
    return fail({ ...log.error, message: `Imported, but the Q&A log could not be kept: ${log.error.message}` });
  }
  // #1739: Completion cannot replace or clear a submission that has since been retired.
  const completionRefused = actions.admit?.();
  if (completionRefused) return completionRefused;
  if (!(await saveImport(key, { submission: { ...submission, done: true } }))) {
    const message = 'Imported, but completion could not be kept on this PC. Retry to finish.';
    return fail({ kind: 'storageFull', message });
  }
  const released = await actions.release(submission.key);
  if (!released.ok) return released;
  if (!released.value) {
    return fail({ kind: 'rejected', message: 'Imported, but completion could not be recorded. Retry to finish.' });
  }
  const removalRefused = actions.admit?.();
  if (removalRefused) return removalRefused;
  dropImport(key);
  return ok(undefined);
}
