import { CURRENT_SCHEMA, Envelope, schemaOf, type Operation } from '../domain/model';
import { errorChainText, fail, ok, type Failure, type Result } from '../domain/result';
import type { Loaded, Transaction } from '../ports';
import type { Folder } from './folder';
import { CHANGED, diskFull, full, NEWER } from './repositoryFailures';
import { noted } from '../ports/errorNotes';
import { expected } from '../domain/errors';

type JournalEntry = { env: Envelope; property: string; bytes?: Buffer };
type JournalText = string | Buffer | null;
type JournalEntries = Map<string, JournalEntry>;
type JournalChanges = Pick<Transaction, 'writes' | 'deletes'>;

const OP = 'dil/1/op/';
const UNOPENED = {
  kind: 'failed' as const,
  message: 'The undo journal can’t be opened just now. Try again in a moment.',
};

const entryOf = (id: string, env: Envelope): JournalEntry => ({
  env, property: `${JSON.stringify(OP + id)}:${JSON.stringify(env)}`,
});

/**
 * The undo journal is one local file, rewritten as a whole. Revisions guard its writes. Each call reopens the
 * file so processes sharing it see each other's entries (#565), but skips reading bytes of an unchanged snapshot.
 */
export class Journal {
  constructor(
    private folder: Pick<Folder, 'read' | 'write' | 'readChanged' | 'writeBytes'>,
    private clock: () => string,
    private file = 'ops.json',
  ) {}

  private last: { text: JournalText; map: JournalEntries; damaged?: boolean } | null = null;
  private version?: string;
  private aside: JournalText = null;
  private unread: { cause: string } | undefined;
  // Confirmed receipts are visible immediately and saved with the next successful journal write.
  private owed = new Map<string, { entry: JournalEntry; base: JournalEntry }>();

  private all(): ReadonlyMap<string, JournalEntry> {
    this.unread = undefined;
    let current: { text: JournalText; version?: string } | undefined;
    try {
      if (this.folder.readChanged) {
        const read = this.folder.readChanged(this.file, this.version);
        if (read) current = { text: read.bytes, version: read.version };
      } else {
        current = { text: this.folder.read(this.file) };
      }
    } catch (error) {
      noted(error, 'reading the journal');
      // A refused read leaves the previous journal in place, or defers the first read.
      this.unread = { cause: errorChainText(error) };
      return this.last ? this.withOwed(this.last.map) : new Map();
    }
    if (current) this.acceptRead(current);
    return this.withOwed(this.last!.map);
  }

  private acceptRead({ text, version }: { text: JournalText; version?: string }) {
    this.version = version;
    const before = this.last?.text;
    if (before === text || (Buffer.isBuffer(before) && Buffer.isBuffer(text) && before.equals(text))) return;
    const { map, damaged } = readJournal(text?.toString() ?? null);
    this.last = { text, map, damaged };
    if (damaged) {
      const error = this.keepAside();
      if (error) noted(error, 'preserving a damaged journal');
    }
  }

  /** Keep the original damaged text before rewriting from the entries that could be read. */
  private keepAside(): unknown {
    const text = this.last?.text;
    if (text == null || !this.last?.damaged || this.aside === text) return null;
    try {
      const original = text.toString();
      if (original.trim()) {
        const stem = `${this.file.replace(/\.json$/, '')}.damaged-${this.clock().replace(/[:.]/g, '-')}`;
        let name = `${stem}.json`;
        for (let suffix = 2; this.folder.read(name) != null; suffix++) name = `${stem}-${suffix}.json`;
        this.folder.write(name, original);
      }
      this.aside = text;
      return null;
    } catch (error) {
      return error;
    }
  }

  static needsReceipt(data: unknown): boolean {
    const state = (data as { state?: unknown } | null)?.state;
    return state === 'pending' || state === 'interrupted';
  }

  private withOwed(snapshot: JournalEntries): ReadonlyMap<string, JournalEntry> {
    if (!this.owed.size) return snapshot;
    const map = new Map(snapshot);
    for (const [id, { entry, base }] of this.owed) {
      if (map.get(id)?.property === base.property) map.set(id, entry);
      else this.owed.delete(id);
    }
    return map;
  }

  pending(): string[] {
    return [...this.all()].filter(([, entry]) => Journal.needsReceipt(entry.env.data)).map(([id]) => id);
  }

  /** Settle a pending operation once this PC's change line is confirmed. */
  landed(ids: string[], writeNow = true) {
    const map = this.all();
    const now = this.clock();
    for (const id of ids) {
      const base = map.get(id);
      if (!base || !Journal.needsReceipt(base.env.data)) continue;
      const data = { ...(base.env.data as object), state: 'succeeded', settledAt: now };
      this.owe(id, base, data, now);
      this.oweUndoLink(id, base.env.data, map, now);
    }
    if (writeNow && this.owed.size) void this.transaction({ writes: [] }, true);
  }

  private owe(id: string, base: JournalEntry, data: unknown, at: string) {
    const env: Envelope = { schema: schemaOf('op', data), kind: 'op', rev: base.env.rev + 1, updatedAt: at, data };
    this.owed.set(id, { entry: entryOf(id, env), base });
  }

  // #1739: A confirmed inverse settles both receipts together using the persisted original revision.
  private oweUndoLink(inverseId: string, pending: unknown, map: ReadonlyMap<string, JournalEntry>, at: string): void {
    const operation = pending as Operation;
    if (operation.command !== 'Undo') return;
    const input = operation.input as { opId?: string; originalRevision?: number } | undefined;
    if (!input?.opId || typeof input.originalRevision !== 'number') return;
    const base = map.get(input.opId);
    if (!base || base.env.rev !== input.originalRevision || base.env.schema > CURRENT_SCHEMA) return;
    const data = base.env.data as Operation | null;
    if (data?.state !== 'succeeded' || data.undoneBy) return;
    this.owe(input.opId, base, { ...data, undoneBy: inverseId }, at);
  }

  readable(): boolean {
    this.all();
    return !(this.unread && !this.last);
  }

  async get(id: string): Promise<Result<Loaded | null>> {
    const entries = this.all();
    if (this.unread && !this.last) return fail({ ...UNOPENED, ...this.unread });
    const entry = entries.get(id);
    return ok(entry ? loaded(id, entry.env) : null);
  }

  async list(): Promise<Result<Loaded[]>> {
    const entries = this.all();
    if (this.unread && !this.last) return fail({ ...UNOPENED, ...this.unread });
    return ok([...entries].map(([id, { env }]) => loaded(id, env)));
  }

  /** Check both journal writes and deletions before committing any shared change. */
  refusal(tx: JournalChanges, map = this.all()): Failure | null {
    if (this.unread && tx.writes.some(({ expectedRev }) => typeof expectedRev === 'number')) {
      return { ...UNOPENED, ...this.unread };
    }
    for (const write of tx.writes) {
      const refused = writeRefusal(write, map.get(write.id)?.env);
      if (refused) return refused;
    }
    for (const { id, expectedRev } of tx.deletes ?? []) {
      const current = map.get(id)?.env;
      if (current && current.schema > CURRENT_SCHEMA) return { kind: 'rejected', message: NEWER };
      const refused = changedRevision(id, expectedRev, current?.rev ?? 0);
      if (refused) return refused;
    }
    return null;
  }

  async transaction(tx: JournalChanges, fresh = false): Promise<Result<Record<string, number>>> {
    const snapshot = this.all();
    // Recovering receipts must never replace another writer's newer journal entries with this cache (#565).
    if (this.unread && (fresh || this.owed.size || !this.last)) return fail({ ...UNOPENED, ...this.unread });
    const refused = this.refusal(tx, snapshot);
    if (refused) return fail(refused);
    const notKept = this.keepAside();
    if (notKept) return fail(full(notKept) ? diskFull(notKept) : { ...UNOPENED, cause: errorChainText(notKept) });

    // A refused replacement must leave the cached snapshot at its last durable revision.
    const map = new Map(snapshot);
    const revs: Record<string, number> = {};
    const updatedAt = this.clock();
    for (const { id, data, keepsSchema } of tx.writes) {
      const current = map.get(id)?.env;
      const rev = (current?.rev ?? 0) + 1;
      revs[id] = rev;
      const schema = Math.max(keepsSchema ? current?.schema ?? 0 : 0, schemaOf('op', data));
      map.set(id, entryOf(id, { schema, kind: 'op', rev, updatedAt, data }));
    }
    for (const { id } of tx.deletes ?? []) map.delete(id);
    const saved = this.writeEntries(map);
    return saved.ok ? ok(revs) : saved;
  }

  private writeEntries(map: JournalEntries): Result<void> {
    const text = this.folder.writeBytes && this.folder.readChanged ? snapshotBytes(map) : snapshotText(map);
    try {
      if (typeof text === 'string') this.folder.write(this.file, text);
      else this.folder.writeBytes!(this.file, text);
    } catch (error) {
      return fail(full(error) ? diskFull(error)
        : { kind: 'failed', message: errorChainText(error) });
    }
    this.last = { text, map };
    // Do not attach a later stat to our write: another process may already have replaced it.
    this.version = undefined;
    return ok(undefined);
  }
}

const OPEN = Buffer.from('{');
const CLOSE = Buffer.from('}');
const COMMA = Buffer.from(',');

function snapshotBytes(map: JournalEntries): Buffer {
  const parts: Buffer[] = [OPEN];
  for (const entry of map.values()) {
    if (parts.length > 1) parts.push(COMMA);
    parts.push(entry.bytes ??= Buffer.from(entry.property, 'utf8'));
  }
  parts.push(CLOSE);
  return Buffer.concat(parts);
}

function snapshotText(map: JournalEntries): string {
  let text = '{';
  let separator = '';
  for (const { property } of map.values()) {
    text += separator + property;
    separator = ',';
  }
  return text + '}';
}

function loaded(id: string, envelope: Envelope): Loaded {
  return { kind: 'op', id, rev: envelope.rev, envelope };
}

function changedRevision(recordId: string, expected: number | 'any' | null, actual: number): Failure | undefined {
  if (typeof expected === 'number' && actual !== expected) {
    return { kind: 'conflict', message: CHANGED, recordId, expected, actual };
  }
}

function writeRefusal(write: Transaction['writes'][number], current: Envelope | undefined): Failure | undefined {
  const { id, keepsSchema, expectedRev } = write;
  if (current && current.schema > CURRENT_SCHEMA && !keepsSchema) return { kind: 'rejected', message: NEWER };
  if (current && expectedRev === null) {
    return { kind: 'conflict', message: CHANGED, recordId: id, actual: current.rev };
  }
  return changedRevision(id, expectedRev, current?.rev ?? 0);
}

/** Repeated entries read as the last one. Unreadable entries mark the original text for preservation. */
function readJournal(text: string | null): { map: JournalEntries; damaged: boolean } {
  const map: JournalEntries = new Map();
  if (text == null) return { map, damaged: false };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    expected(error, SyntaxError);
    return { map: readDamagedJournal(text), damaged: true };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { map: readDamagedJournal(text), damaged: true };
  let damaged = false;
  for (const [key, value] of Object.entries(raw)) {
    if (!key.startsWith(OP) || !takeEntry(map, key, value)) damaged = true;
  }
  return { map, damaged };
}

function takeEntry(map: JournalEntries, key: string, value: unknown): boolean {
  const parsed = Envelope.safeParse(value);
  if (!parsed.success) return false;
  const id = key.slice(OP.length);
  map.set(id, entryOf(id, parsed.data));
  return true;
}

function readDamagedJournal(text: string): JournalEntries {
  const map: JournalEntries = new Map();
  const prefix = `"${OP}`;
  for (let at = text.indexOf(prefix); at >= 0;) {
    const end = takeWholeEntry(map, text, at);
    at = text.indexOf(prefix, end ?? at + prefix.length);
  }
  return map;
}

function takeWholeEntry(map: JournalEntries, text: string, at: number): number | undefined {
  const keyEnd = stringEnd(text, at);
  if (keyEnd < 0) return;
  const colon = afterSpace(text, keyEnd);
  if (text[colon] !== ':') return;
  const start = afterSpace(text, colon + 1);
  const end = objectEnd(text, start);
  // An entry with a missing brace must not swallow entries that follow it.
  if (end < 0 || keyAt(text, text.indexOf(`"${OP}`, start), end)) return;
  try {
    if (takeEntry(map, JSON.parse(text.slice(at, keyEnd)), JSON.parse(text.slice(start, end)))) return end;
  } catch (error) {
    expected(error, SyntaxError);
    // Leave the partial entry out and continue looking for whole entries.
  }
}

function afterSpace(text: string, at: number): number {
  while (/\s/.test(text[at] ?? '')) at++;
  return at;
}

/** Whether another journal key starts before the end of this candidate entry. */
function keyAt(text: string, at: number, end: number): boolean {
  for (; at >= 0 && at < end; at = text.indexOf(`"${OP}`, at + 1)) {
    const keyEnd = stringEnd(text, at);
    if (keyEnd < 0) continue;
    if (text[afterSpace(text, keyEnd)] === ':') return true;
  }
  return false;
}

/** Index past the closing quote, or -1 if the string is cut off. */
function stringEnd(text: string, at: number): number {
  for (let index = at + 1; index < text.length; index++) {
    if (text[index] === '\\') index++;
    else if (text[index] === '"') return index + 1;
    else if (text[index] === '\n') return -1;
  }
  return -1;
}

/** Index past the closing brace, or -1 if there is no whole object. */
function objectEnd(text: string, at: number): number {
  if (text[at] !== '{') return -1;
  let depth = 0;
  for (let index = at; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      index = stringEnd(text, index) - 1;
      if (index < 0) return -1;
    } else if (char === '{' || char === '[') depth++;
    else if ((char === '}' || char === ']') && --depth === 0) return index + 1;
  }
  return -1;
}
