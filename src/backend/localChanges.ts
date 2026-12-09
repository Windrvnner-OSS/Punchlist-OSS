/** Record-file recovery: an uncertain append proves ownership, never permission to replay. */
import { sha256Hex } from '../domain/checklist';
import type { Folder } from './logRepository';
import { failedAs, failedWith, fail, ok, type Result } from '../domain/result';
import { compareHint, forgetCompared, noteCompared, noteComparedIf, shareOwn, TORN_MARK, wholeLines } from './ownFile';
import { expected } from '../domain/errors';
import { noted } from '../ports/errorNotes';

interface Attempt {
  readonly file: string;
  readonly sidecar: string;
  readonly pc: string;
  readonly seq: number;
  readonly sha256: string;
  readonly operation: string | null;
}
const UNREADABLE = 'Pending change ownership could not be read';
class OwnershipError extends Error {}

/** Compact ownership keeps the exact line's identity without a second transaction-sized payload (#503). */
function readAttempt(value: unknown, sidecar: string): Attempt {
  const entry = value as { file?: unknown; text?: unknown } | null;
  if (!entry || typeof entry.file !== 'string' || !/^changes-[A-Za-z0-9_-]+\.jsonl$/.test(entry.file)
    || typeof entry.text !== 'string') throw new OwnershipError(UNREADABLE);
  const line = JSON.parse(entry.text);
  const identity = identityOf(entry.file, line, sidecar);
  if (entry.text.includes('\n') || line.proof !== 1 || typeof line.sha256 !== 'string'
    || !/^[a-f0-9]{64}$/.test(line.sha256)) {
    throw new OwnershipError(UNREADABLE);
  }
  return attemptOf({ ...identity, sidecar, sha256: line.sha256 }, line.op);
}

/** The journal line about to be appended is identified by its own bytes, without its newline (#503). */
function attemptOfLine(file: string, text: string, sidecar: string): Attempt {
  if (!text.endsWith('\n') || text.slice(0, -1).includes('\n')) throw new OwnershipError(UNREADABLE);
  const line = JSON.parse(text);
  const identity = identityOf(file, line, sidecar);
  return attemptOf({ ...identity, sidecar, sha256: sha256Hex(text.slice(0, -1)) }, line.op);
}

/** A line's PC and sequence must match its own file name and sidecar, or it was not written by this PC. */
function identityOf(file: unknown, line: { pc?: unknown; seq?: unknown } | null, sidecar: string) {
  if (typeof file !== 'string' || !/^changes-[A-Za-z0-9_-]+\.jsonl$/.test(file)) throw new OwnershipError(UNREADABLE);
  if (typeof line?.pc !== 'string' || !/^[A-Za-z0-9_-]+$/.test(line.pc)
    || typeof line.seq !== 'number' || !Number.isSafeInteger(line.seq) || line.seq < 1
    || !file.startsWith(`changes-${line.pc}-`) || sidecar !== `pending-changes-${line.pc}.json`) {
    throw new OwnershipError(UNREADABLE);
  }
  return { file, pc: line.pc, seq: line.seq };
}

/** The operation that wrote a line is optional; when present it must be text. */
function attemptOf(identity: Omit<Attempt, 'operation'>, op: unknown): Attempt {
  if (op !== undefined && op !== null && typeof op !== 'string') throw new OwnershipError(UNREADABLE);
  return { ...identity, operation: typeof op === 'string' ? op : null };
}

export class LocalChanges {
  private attempts = new Map<string, Attempt>();
  private sidecar: string;
  seq = 0;

  constructor(private local: Folder, id: string) {
    this.sidecar = `pending-changes-${id}.json`;
    for (const name of local.list().filter((name) => /^pending-changes-.*\.json$/.test(name))) {
      const values: unknown = JSON.parse(local.read(name) ?? '[]');
      if (!Array.isArray(values)) throw new OwnershipError(UNREADABLE);
      for (const value of values) {
        const attempt = readAttempt(value, name);
        const key = `${attempt.pc}:${attempt.seq}`;
        const earlier = this.attempts.get(key);
        if (earlier && (earlier.file !== attempt.file || earlier.sha256 !== attempt.sha256)) {
          throw new OwnershipError(UNREADABLE);
        }
        this.attempts.set(key, attempt);
        if (attempt.pc === id) this.seq = Math.max(this.seq, attempt.seq);
      }
    }
  }

  private find(line: string): Attempt | undefined {
    if (!this.attempts.size) return;
    let parsed: { pc?: string; seq?: number } | null;
    try { parsed = JSON.parse(line); }
    catch (error) { expected(error, SyntaxError); return; }
    if (typeof parsed?.pc !== 'string' || typeof parsed.seq !== 'number'
      || !Number.isSafeInteger(parsed.seq) || parsed.seq < 1) return;
    const attempt = this.attempts.get(`${parsed.pc}:${parsed.seq}`);
    if (attempt && attempt.sha256 !== sha256Hex(line)) throw new OwnershipError(UNREADABLE);
    return attempt;
  }

  has(line: string): boolean { return !!this.find(line); }

  /**
   * A shared line proves only its own exact bytes. The same PC and sequence with other bytes was written by a copied
   * install under this id, so it is not this PC's pending change; local journal reads stay strict (#112).
   */
  sharedIsPending(line: string): boolean {
    try {
      return this.has(line);
    } catch (error) {
      if (error instanceof OwnershipError) return false;
      throw error;
    }
  }

  get hasPending(): boolean { return this.attempts.size > 0; }

  pendingFiles(id: string): Set<string> {
    const files = new Set<string>();
    for (const attempt of this.attempts.values()) {
      if (attempt.operation === id) files.add(attempt.file);
    }
    return files;
  }

  /** A JSON object without its newline was not acknowledged; keep its bytes before the next append. */
  private repair(name: string): string {
    const text = this.local.read(name) ?? '';
    if (!text || text.endsWith('\n')) return text;
    const end = text.lastIndexOf('\n') + 1;
    const aside = `torn-${name}`;
    this.local.write(aside, (this.local.read(aside) ?? '') + JSON.stringify(text.slice(end)) + '\n');
    this.local.write(name, text.slice(0, end));
    return text.slice(0, end);
  }

  /** The current and previous install's journal may settle only complete, confirmed local lines. */
  ownLines(owner: string): string[] {
    const lines: string[] = [];
    try {
      for (const name of this.local.list()) {
        if (!name.startsWith(`changes-${owner}-`) || !/^changes-.+\.jsonl$/.test(name)) continue;
        lines.push(...wholeLines(this.local.read(name) ?? '').filter((line) => !this.has(line)));
      }
    } catch (error) {
      if (error instanceof OwnershipError) throw error;
      // Unreadable lines cannot settle an operation.
    }
    return lines;
  }

  /** Record files exclude pending lines; an incomplete shared tail is invalidated only for the active owner. */
  heal(shared: Folder, name: string, whole = false): void {
    try {
      // a size alone never says the copies agree (#784); a hint (sizes and time) holds only for a short while
      const hint = compareHint(shared, this.local, name);
      if (!whole && hint.same) return;
      const there = shared.read(name) ?? '';
      const torn = !!there && !there.endsWith('\n');
      const missing = this.missingFrom(there, name, !whole && torn);
      if (missing) shared.append(name, missing);
      // after a write of ours, or with a torn end not ended yet, the file is not "compared"
      if (missing || torn) forgetCompared(shared, name);
      else noteCompared(shared, name, hint.key);
    } catch (error) {
      forgetCompared(shared, name);
      if (error instanceof OwnershipError) throw error;
      noted(error, `healing the change file ${name}`);          // tried again at the next read or write
    }
  }

  /** What ends a torn shared tail before repaired lines: a mark for the active owner, else a line end (#784). */
  private endOfTorn(there: string, markTorn: boolean, lines: string): string {
    if (markTorn) return TORN_MARK;
    return there && !there.endsWith('\n') && lines ? '\n' : '';
  }

  /** The text to add to a shared copy `there`: the lines of this PC's file it lacks, after a mark on a torn end. */
  private missingFrom(there: string, name: string, markTorn: boolean): string {
    const mine = wholeLines(this.repair(name)).filter((line) => !this.has(line));
    const seen = new Set(wholeLines(there));
    const lost = mine.filter((line) => !seen.has(line));
    const lines = lost.length ? lost.join('\n') + '\n' : '';
    return this.endOfTorn(there, markTorn, lines) + lines;
  }

  private save(next: typeof this.attempts, sidecar: string): void {
    const values = [...next.values()].filter((attempt) => attempt.sidecar === sidecar)
      .map(({ file, pc, seq, sha256, operation }) => ({
        file, text: JSON.stringify({ proof: 1, pc, seq, sha256, op: operation }),
      }));
    this.local.write(sidecar, JSON.stringify(values));
    this.attempts = next;
  }

  /** Durable ownership is kept before append; only observed shared lines may recover a failed save. */
  appendShared(shared: Folder, file: string, text: string, full: (error: unknown) => boolean): Result<void> {
    const localFailure = (error: unknown) => (full(error)
      ? fail<void>({ kind: 'storageFull', message: 'The disk is full' })
      : failedWith('This PC’s own copy of the changes cannot be written to', error));
    const clean = compareHint(shared, this.local, file).same;
    let attempt: Attempt;
    try {
      attempt = this.append(file, text);
    } catch (error) {
      return localFailure(error);
    }
    try {
      shareOwn(shared, this.local, file, text, true);
    } catch (error) {
      return full(error) ? fail({ kind: 'storageFull', message: 'The disk is full' })
        : failedAs('unreachable', 'The Punchlist folder cannot be written to', error);
    }
    try {
      this.finish(attempt);
    } catch (error) {
      return localFailure(error);
    }
    noteComparedIf(clean, shared, this.local, file);
    return ok(undefined);
  }

  append(file: string, text: string): Attempt {
    const attempt = attemptOfLine(file, text, this.sidecar);
    const next = new Map(this.attempts);
    next.set(`${attempt.pc}:${attempt.seq}`, attempt);
    this.save(next, this.sidecar);
    this.repair(file);
    this.local.append(file, text);
    return attempt;
  }

  /** Clear only the exact attempt returned by append or verified by find. */
  finish(attempt: Attempt): void {
    const key = `${attempt.pc}:${attempt.seq}`;
    if (this.attempts.get(key) !== attempt) return;
    const next = new Map(this.attempts);
    next.delete(key);
    this.save(next, attempt.sidecar);
  }

  /** Promote exact shared evidence only after its canonical local line is durable. */
  confirm(line: string): boolean {
    const attempt = this.find(line);
    if (!attempt) return false;
    try {
      if (!wholeLines(this.repair(attempt.file)).includes(line)) this.local.append(attempt.file, line + '\n');
      this.finish(attempt);
      return true;
    } catch (error) { noted(error, 'writing a change line'); return false; }
  }
}
