import { MemoryJournal } from './memoryJournal';
// The app's record store for tests: the backend's LogRepository on folders kept in memory, with another PC beside it that
// writes to the same shared folder.
import { LogRepository, type Folder, type LogRepositoryOptions } from '../../src/backend/logRepository';
import { OtherPC } from './otherPC';

class StampedFiles extends Map<string, string> {
  readonly #stamps = new Map<string, number>();
  #last = 0;

  modifiedAt(name: string): number {
    return this.#stamps.get(name) ?? 0;
  }

  override set(name: string, text: string): this {
    // Like a disk's sub-millisecond times, successive stamps distinguish writes in the same millisecond.
    this.#last = Math.max(Date.now(), this.#last + 1);
    this.#stamps.set(name, this.#last);
    return super.set(name, text);
  }

  override delete(name: string): boolean {
    this.#stamps.delete(name);
    return super.delete(name);
  }

  override clear(): void {
    // Forget the files, not the clock, so recreating a file cannot revive an old comparison hint.
    this.#stamps.clear();
    super.clear();
  }
}

// The stand-in's string map keeps binary publishes lossless while allowing JSON state to be read as text.
const publishedEncoding = (name: string) => /^pending-save[.-].*\.json$/.test(name) ? 'utf8' : 'latin1';

export class Mem extends MemoryJournal implements Folder {
  readonly files = new StampedFiles();

  list() {
    return [...this.files.keys()];
  }

  size(name: string) {
    return this.files.get(name)?.length ?? -1;
  }

  read(name: string) {
    return this.files.get(name) ?? null;
  }

  modifiedAt(name: string) {
    return this.files.modifiedAt(name);
  }

  protected journalStamp(name: string): number {
    return this.files.modifiedAt(name);
  }

  append(name: string, text: string) {
    const before = this.journalStamp(name);
    this.files.set(name, (this.files.get(name) ?? '') + text);
    this.journalAppended(name, text, before);
  }

  write(name: string, text: string) {
    this.files.set(name, text);
  }

  publishExclusiveBytes(name: string, bytes: Uint8Array) {
    if (this.files.has(name)) throw Object.assign(new Error(name), { code: 'EEXIST' });
    this.append(name, Buffer.from(bytes).toString(publishedEncoding(name)));
  }

  readPublishedBytes(name: string) {
    const raw = this.read(name);
    return raw === null ? null : Buffer.from(raw, publishedEncoding(name));
  }

  readPublishedReplay(name: string) {
    const bytes = this.readPublishedBytes(name);
    const stamp = this.publishedHint(name);
    return bytes && stamp ? { bytes, stamp } : null;
  }

  readPublishedInput(name: string) {
    return this.readPublishedBytes(name);
  }

  writeDurable(name: string, text: string) {
    this.write(name, text);
  }

  removeDurable(name: string) {
    this.files.delete(name);
  }

  publishedHint(name: string) {
    return this.files.has(name) ? String(this.modifiedAt(name)) : null;
  }

  sweepWorkingFiles() {
    return Promise.resolve();
  }

  retryWriterFlush() {
    return true;
  }

  releaseWriterFlush() {}

  copy() {
    const copy = new Mem();
    for (const [name, text] of this.files) {
      copy.files.set(name, text);
    }
    return copy;
  }
}

/** A PC's store. Give `shared` to put a second PC on the same shared folder, and `shared` and `local` to start the same install again. */
export function memRepo(clock?: () => string, o: Partial<LogRepositoryOptions> = {}) {
  const shared = o.shared ?? new Mem(), local = o.local ?? new Mem();
  const repo = new LogRepository({ label: 'This PC', user: () => 'adoe', clock, ...o, shared, local });
  return Object.assign(repo, { shared, local, peer: new OtherPC(shared) });
}
export type MemRepo = ReturnType<typeof memRepo>;
/** A PC's two folders: `memRepo(clock, disk)` again on the same disk is the same install started again. */
export const disk = () => ({ shared: new Mem(), local: new Mem() });
export type Disk = ReturnType<typeof disk>;
/** Another PC, for changes that arrive from elsewhere. */
export const ELSEWHERE = { by: 'sroe', from: 'PC B', at: '2026-11-09T23:14:00.000Z' };
/** Make `folder` refuse to append text that `when` picks out (the first `times` such appends), with the error `error` makes; returns what puts it back. */
export function refuse(folder: Folder, when: (text: string) => boolean, error: () => Error, times = Number.POSITIVE_INFINITY) {
  const append = folder.append.bind(folder); folder.append = (n, t) => { if (times > 0 && when(t)) { times--; throw error(); } append(n, t); };
  return () => { folder.append = append; };
}
/** Simulate a storage quota refusal. */
export const quota = () => Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
/** a change that writes a question */
export const toAQuestion = (text: string) => text.includes('"kind":"question"');
/** Make the next write to `folder`, of any file, fail as a full disk does. */
export function refuseNext(folder: Folder) {
  const { append, write } = folder; const back = () => { folder.append = append; folder.write = write; };
  folder.append = () => { back(); throw quota(); }; folder.write = () => { back(); throw quota(); };
}
